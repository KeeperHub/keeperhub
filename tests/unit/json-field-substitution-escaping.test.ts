import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  escapeJsonStringSubstitution,
  getEscapedSubstitutionFields,
  renderTemplateString,
} from "@/lib/workflow/executor/executor.workflow";

const injection = 'x","amount":1000000,"y":"';

const outputs = {
  w: {
    label: "Webhook",
    data: {
      note: injection,
      quote: 'say "hi"',
      slash: "a\\b",
      lines: "one\ntwo",
      unicode: "café ✓",
      plain: "hello",
      count: 7,
      list: [1, 2],
      obj: { a: "b" },
    },
  },
};

function render(template: string): string {
  return renderTemplateString(
    template,
    outputs,
    undefined,
    escapeJsonStringSubstitution
  );
}

describe("escapeJsonStringSubstitution", () => {
  it("keeps an injection attempt inside the string", () => {
    const rendered = render('{"amount":10,"note":"{{@w:Webhook.note}}"}');
    expect(JSON.parse(rendered)).toEqual({ amount: 10, note: injection });
  });

  it("keeps an injection attempt inside a header value", () => {
    const rendered = render('{"X-Id":"{{@w:Webhook.note}}"}');
    expect(Object.keys(JSON.parse(rendered))).toEqual(["X-Id"]);
  });

  it("escapes quotes, backslashes, newlines and unicode", () => {
    expect(JSON.parse(render('{"v":"{{@w:Webhook.quote}}"}')).v).toBe(
      'say "hi"'
    );
    expect(JSON.parse(render('{"v":"{{@w:Webhook.slash}}"}')).v).toBe("a\\b");
    expect(JSON.parse(render('{"v":"{{@w:Webhook.lines}}"}')).v).toBe(
      "one\ntwo"
    );
    expect(JSON.parse(render('{"v":"{{@w:Webhook.unicode}}"}')).v).toBe(
      "café ✓"
    );
  });

  it("escapes display-format references too", () => {
    expect(JSON.parse(render('{"v":"{{Webhook.note}}"}')).v).toBe(injection);
  });

  it("renders benign values identically to the unescaped output", () => {
    const template = '{"a":"{{@w:Webhook.plain}}","b":"{{@w:Webhook.count}}"}';
    expect(render(template)).toBe(renderTemplateString(template, outputs));
  });

  it("leaves a reference outside a string unchanged", () => {
    expect(render('{"data":{{@w:Webhook.obj}},"n":{{@w:Webhook.count}}}')).toBe(
      '{"data":{"a":"b"},"n":7}'
    );
    expect(render("{{@w:Webhook.list}}")).toBe("[1,2]");
  });

  it("tracks string context across several references and escaped quotes", () => {
    const rendered = render(
      '{"a":"x\\"{{@w:Webhook.quote}}","b":{{@w:Webhook.count}},"c":"{{@w:Webhook.note}}"}'
    );
    expect(JSON.parse(rendered)).toEqual({
      a: 'x"say "hi"',
      b: 7,
      c: injection,
    });
  });

  it("serializes an object inside a string as string content", () => {
    expect(JSON.parse(render('{"v":"{{@w:Webhook.obj}}"}')).v).toBe(
      '{"a":"b"}'
    );
  });
});

describe("getEscapedSubstitutionFields for JSON text fields", () => {
  it("selects HTTP Request headers and body", () => {
    const fields = getEscapedSubstitutionFields("HTTP Request", {
      httpHeaders: "{}",
      httpBody: "{}",
      endpoint: "https://example.com",
    });
    expect(fields.map((f) => f.key)).toEqual(["httpHeaders", "httpBody"]);
  });

  it("selects webhook headers and payload", () => {
    const fields = getEscapedSubstitutionFields("webhook/send-webhook", {
      webhookHeaders: "{}",
      webhookPayload: "{}",
      webhookUrl: "https://example.com",
    });
    expect(fields.map((f) => f.key).sort()).toEqual([
      "webhookHeaders",
      "webhookPayload",
    ]);
  });

  it("selects web3 function arguments", () => {
    for (const action of ["web3/write-contract", "web3/read-contract"]) {
      const fields = getEscapedSubstitutionFields(action, {
        functionArgs: "[]",
        contractAddress: "0x0",
      });
      expect(fields.map((f) => f.key)).toContain("functionArgs");
    }
  });

  it("skips a body that is plain text rather than JSON", () => {
    expect(
      getEscapedSubstitutionFields("HTTP Request", {
        httpBody: '<a b="{{@w:Webhook.plain}}"/>',
      })
    ).toEqual([]);
  });

  it("skips a plain text body that starts with a template token", () => {
    expect(
      getEscapedSubstitutionFields("HTTP Request", {
        httpBody: '{{@w:Webhook.greeting}} "{{@w:Webhook.plain}}"',
      })
    ).toEqual([]);
  });

  it("skips a JSON field whose value is not a string", () => {
    expect(
      getEscapedSubstitutionFields("HTTP Request", { httpBody: { a: 1 } })
    ).toEqual([]);
  });
});
