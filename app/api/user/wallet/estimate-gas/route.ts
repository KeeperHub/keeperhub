import { eq } from "drizzle-orm";
import { ethers } from "ethers";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { apiError } from "@/lib/api-error";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { chains } from "@/lib/db/schema";
import { ErrorCategory, logSystemError, logUserError } from "@/lib/logging";
import { getActiveOrgId } from "@/lib/middleware/org-context";
import { RpcRouteError, rpc, rpcScopeForOrganization } from "@/lib/rpc/engine";
import { extraNetworkFee, paysFeeInToken } from "@/lib/web3/drain-amount";
import { getGasStrategy } from "@/lib/web3/gas-strategy";
import {
  convertAmountForWrite,
  resolveForWrite,
} from "@/lib/web3/ui-multiplier";
import { getOrganizationWalletAddress } from "@/lib/web3/wallet-helpers";

const ERC20_TRANSFER_ABI = [
  "function transfer(address to, uint256 amount) returns (bool)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address owner) view returns (uint256)",
];

async function validateUserAndOrganization(request: Request) {
  const session = await auth.api.getSession({ headers: request.headers });

  if (!session?.user) {
    return { error: "Unauthorized", status: 401 } as const;
  }

  const activeOrgId = getActiveOrgId(session);
  if (!activeOrgId) {
    return {
      error: "No active organization. Please select or create an organization.",
      status: 400,
    } as const;
  }

  const activeMember = await auth.api.getActiveMember({
    headers: await headers(),
  });
  if (!activeMember) {
    return {
      error: "You are not a member of the active organization",
      status: 403,
    } as const;
  }

  const role = activeMember.role;
  if (role !== "admin" && role !== "owner") {
    return {
      error: "Only organization admins and owners can estimate withdrawals",
      status: 403,
    } as const;
  }

  return { organizationId: activeOrgId };
}

export async function POST(request: Request) {
  try {
    const validation = await validateUserAndOrganization(request);
    if ("error" in validation) {
      return NextResponse.json(
        { error: validation.error },
        { status: validation.status }
      );
    }
    const { organizationId } = validation;

    const body = await request.json();
    const { chainId: rawChainId, tokenAddress, recipient } = body;
    // After "Max" the server works out the amount, as the withdrawal does.
    const fromMax = body.fromMax === true && Boolean(tokenAddress);
    const amount = fromMax ? "1" : body.amount;

    if (!(rawChainId && amount && recipient)) {
      return NextResponse.json(
        { error: "Missing required fields: chainId, amount, recipient" },
        { status: 400 }
      );
    }

    const chainId = Number.parseInt(String(rawChainId), 10);
    if (Number.isNaN(chainId)) {
      return NextResponse.json({ error: "Invalid chainId" }, { status: 400 });
    }

    if (!ethers.isAddress(recipient)) {
      return NextResponse.json(
        { error: "Invalid recipient address" },
        { status: 400 }
      );
    }

    const parsedAmount = Number.parseFloat(amount);
    if (Number.isNaN(parsedAmount) || parsedAmount <= 0) {
      return NextResponse.json({ error: "Invalid amount" }, { status: 400 });
    }

    const chainResult = await db
      .select()
      .from(chains)
      .where(eq(chains.chainId, chainId))
      .limit(1);

    if (chainResult.length === 0) {
      return NextResponse.json(
        { error: `Chain ${chainId} not found` },
        { status: 404 }
      );
    }

    const chain = chainResult[0];
    const walletAddress = await getOrganizationWalletAddress(organizationId);
    const { manager: rpcManager } = await rpc.evm(
      rpcScopeForOrganization(organizationId),
      chainId
    );

    const estimatedGas = await rpcManager.executeWithFailover(
      async (provider): Promise<bigint> => {
        if (tokenAddress) {
          const contract = new ethers.Contract(
            tokenAddress,
            ERC20_TRANSFER_ABI,
            provider
          );
          if (fromMax) {
            // Where the fee comes out of the token, the whole balance can
            // never be sent.
            const probe: bigint = paysFeeInToken(chainId, tokenAddress)
              ? BigInt(1)
              : await contract.balanceOf(walletAddress);
            return await contract.transfer.estimateGas(recipient, probe, {
              from: walletAddress,
            });
          }
          const decimalsBig: bigint = await contract.decimals();
          const decimals = Number(decimalsBig);
          // Must match what the withdraw route will actually send. Estimating
          // the unscaled amount on an ERC-8056 token probes a transfer several
          // times larger than the real one, which reverts against the holder's
          // balance and blocks a withdraw that would have succeeded.
          const mult = await resolveForWrite(
            (op) => op(provider),
            chainId,
            tokenAddress,
            rpcManager.cacheKey
          );
          if (!mult.ok) {
            throw mult.error;
          }
          const converted = convertAmountForWrite(
            ethers.parseUnits(amount, decimals),
            mult.multiplier
          );
          if (!converted.ok) {
            throw new Error(converted.error);
          }
          const amountWei = converted.raw;
          return await contract.transfer.estimateGas(recipient, amountWei, {
            from: walletAddress,
          });
        }
        // Native EOA-to-EOA gasUsed is value-independent (always 21000), so we
        // probe with 1 wei. Using parseEther(amount) causes the node to reject
        // the estimate with INSUFFICIENT_FUNDS whenever amount >= balance:
        // displayed balances round half-up to 6 decimals, so on chains with
        // cheap native gas (Arbitrum One) a user typing their shown balance
        // trips `balance < value + gas*price` and the whole endpoint 500s.
        return await provider.estimateGas({
          from: walletAddress,
          to: recipient,
          value: BigInt(1),
        });
      }
    );

    // Through the manager, so a failing fee read fails over and its error
    // carries no endpoint URL.
    const gasConfig = await getGasStrategy().getGasConfig(
      rpcManager.getProvider(),
      estimatedGas,
      chainId,
      undefined,
      undefined,
      rpcManager
    );

    // Match what the withdraw route will actually prepay on-chain. EIP-1559
    // rejects a tx when balance < value + gasLimit * maxFeePerGas, so the
    // Max button must reserve that full amount, not just estimatedGas *
    // maxFeePerGas. Any unused gas is refunded after the tx mines, but the
    // node won't accept it otherwise.
    const gasCostWei =
      gasConfig.gasLimit * gasConfig.maxFeePerGas +
      (await rpcManager.executeWithFailover((provider) =>
        extraNetworkFee(provider, chainId, gasConfig.gasLimit)
      ));

    return NextResponse.json({
      gasCostWei: gasCostWei.toString(),
      gasCostEth: ethers.formatEther(gasCostWei),
      nativeSymbol: chain.symbol,
      estimatedGas: estimatedGas.toString(),
      gasLimit: gasConfig.gasLimit.toString(),
      maxFeePerGasGwei: ethers.formatUnits(gasConfig.maxFeePerGas, "gwei"),
    });
  } catch (error) {
    if (error instanceof RpcRouteError) {
      logUserError(
        ErrorCategory.CONFIGURATION,
        "[EstimateGas] No route",
        error,
        {
          endpoint: "/api/user/wallet/estimate-gas",
        }
      );
      return apiError(error, "Failed to estimate gas", 400);
    }
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[EstimateGas] Failed",
      error,
      {
        endpoint: "/api/user/wallet/estimate-gas",
        operation: "post",
      }
    );
    return apiError(error, "Failed to estimate gas");
  }
}
