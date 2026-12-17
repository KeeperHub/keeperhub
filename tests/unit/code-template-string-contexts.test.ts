import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { processCodeTemplates } from "@/lib/workflow/executor/executor.workflow";

const HOSTILE = "a\"b'c`d\u0024{globalThis.pwned = 1}e\\f\ng";

function outputs(value: unknown) {
  return { n: { label: "Node", data: { v: value } } };
}

function run(code: string, value: unknown): unknown {
  const rendered = processCodeTemplates(code, outputs(value));
  const sandbox: Record<string, unknown> = {};
  const result = runInNewContext(`(() => {\n${rendered}\n})()`, sandbox);
  expect(sandbox.pwned).toBeUndefined();
  return result;
}

const REF = "{{@n:Node.v}}";

describe("processCodeTemplates string contexts", () => {
  it("keeps expression position values identical", () => {
    expect(run(`return ${REF};`, HOSTILE)).toBe(HOSTILE);
    expect(run(`return ${REF};`, 5)).toBe(5);
    expect(run(`return ${REF};`, { a: [1, "x"] })).toEqual({ a: [1, "x"] });
    expect(run(`return String(${REF});`, null)).toBe("null");
  });

  it("renders the JSON text inside double-quoted strings", () => {
    expect(run(`return "v=${REF}";`, HOSTILE)).toBe(
      `v=${JSON.stringify(HOSTILE)}`
    );
    expect(run(`return "n=${REF}";`, 5)).toBe("n=5");
    expect(run(`return "b=${REF}";`, true)).toBe("b=true");
  });

  it("renders the JSON text inside single-quoted strings", () => {
    expect(run(`return 'v=${REF}'.length;`, HOSTILE)).toBe(
      `v=${JSON.stringify(HOSTILE)}`.length
    );
    expect(run(`return 'n=${REF}';`, null)).toBe("n=null");
  });

  it("renders the JSON text inside template literals", () => {
    expect(run(`return \`v=${REF}\`;`, HOSTILE)).toBe(
      `v=${JSON.stringify(HOSTILE)}`
    );
    expect(run(`return \`n=${REF}\`;`, 5)).toBe("n=5");
  });

  it("treats refs inside template expressions as expressions", () => {
    expect(run(`return \`x=\${ ${REF}.length }\`;`, "abc")).toBe("x=3");
  });

  it("does not let a preceding backslash break the literal", () => {
    expect(run(`return "p\\${REF}";`, 'q"; globalThis.pwned = 1; "')).toEqual(
      expect.any(String)
    );
  });

  it("keeps member access on a quoted literal bound to the whole literal", () => {
    expect(run(`return "ab{{@n:Node.v}}".length;`, 5)).toBe(3);
    expect(run(`return 'ab${REF}'.toUpperCase();`, "x")).toBe('AB"X"');
  });

  it("keeps a quoted object key working", () => {
    expect(run(`return { "k${REF}": 1 };`, 5)).toEqual({ k5: 1 });
  });

  it("binds values as data, never as source text", () => {
    const rendered = processCodeTemplates(
      `return "v=${REF}";`,
      outputs(HOSTILE)
    );
    expect(rendered.endsWith('return ("v=" + __kh_refs[0] + "");')).toBe(true);
    expect(rendered.split("\n")).toHaveLength(1);
  });

  it("leaves code without string refs unchanged", () => {
    expect(processCodeTemplates(`return ${REF};`, outputs(5))).toBe(
      "return 5;"
    );
  });

  it("leaves refs in comments untouched", () => {
    expect(processCodeTemplates(`// ${REF}\nreturn 1;`, outputs("x"))).toBe(
      `// ${REF}\nreturn 1;`
    );
  });

  it("keeps a leading use strict directive in effect", () => {
    expect(
      run(
        `"use strict";\nreturn (function () { return this === undefined; })() && "${REF}";`,
        "x"
      )
    ).toBe('"x"');
    expect(
      run(
        `'use strict'\nreturn (function () { return this === undefined; })() && "${REF}";`,
        "x"
      )
    ).toBe('"x"');
  });
});
