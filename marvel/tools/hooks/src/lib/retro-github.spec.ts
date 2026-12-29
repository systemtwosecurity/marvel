import { collectReviews, type GhRunner } from "./retro-github";

const REPO = "acme/widgets";
const DAY = { start: "2026-12-03", end: "2026-12-03" };

const finding = (id: number) =>
  JSON.stringify({
    id,
    in_reply_to_id: null,
    created_at: "2026-12-03T09:00:00Z",
    user: { login: "github-actions[bot]" },
    body: "**[BUG]** — boom\n**Severity**: HIGH",
    path: "src/a.ts",
    line: 3,
    url: null,
  });

function ghWith(prs: number[], failing: Set<string> = new Set()): GhRunner {
  return (args) => {
    if (args[0] === "pr" && args[1] === "list") {
      return JSON.stringify(prs.map((number) => ({ number, title: `PR ${number}`, headRefName: `b/${number}`, body: "" })));
    }
    const endpoint = args[2].replace(`repos/${REPO}/`, "");
    if (failing.has(endpoint)) throw new Error("net/http: TLS handshake timeout");
    return endpoint.startsWith("pulls/") ? finding(Number(endpoint.split("/")[1]) * 10) : "";
  };
}

describe("collectReviews", () => {
  it("refuses a day whose search reached GitHub's 1,000-result limit", () => {
    const thousand = Array.from({ length: 1000 }, (_, index) => index + 1);
    const warnings: string[] = [];
    expect(() => collectReviews(REPO, DAY, ghWith(thousand), (message) => warnings.push(message))).toThrow(
      "2026-12-03 returned 1000 merged PRs, the search limit: the window would be incomplete.",
    );
    expect(warnings).toEqual([]);
  });

  it("warns about an endpoint it could not read, names it, and still collects the others", () => {
    const warnings: string[] = [];
    const collected = collectReviews(REPO, DAY, ghWith([7, 8], new Set(["pulls/7/comments"])), (message) =>
      warnings.push(message),
    );

    expect(collected.findings.map((f) => f.id)).toEqual([80]);
    expect(collected.skippedEndpoints).toEqual(["pulls/7/comments"]);
    expect(warnings).toEqual(["Skipping pulls/7/comments: net/http: TLS handshake timeout"]);
  });
});
