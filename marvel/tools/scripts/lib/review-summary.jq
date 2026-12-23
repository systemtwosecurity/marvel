# Reads the PR review bot's summary out of a PR's comments (a JSON array).
# Input: the comments. Args: $head, the PR's head commit, and $bot, `reviewBot` of marvel/repo.json or null.
# The section rules must match the ones the review bot's own summary writer applies.

def section($label):
  reduce (split("\n")[] | sub("^\\s*([-*]\\s+)?"; "") | sub("\\s+$"; "") | select(. != "")) as $line
    ({state: "before", lines: []};
      if .state == "before" and ($line | startswith("**\($label)**")) then
        .state = "in"
        | .lines += [$line | sub("^\\*\\*[^*]*\\*\\*(\\s*\\([^)]*\\))?\\s*[:\\-—–]?\\s*([-*]\\s+)?"; "") | select(. != "")]
      elif .state == "in" then
        if $line | test("^(\\*\\*[^\\[*][^*]*\\*\\*\\s*([:(]|$)|#{1,6}\\s|<!--)") then .state = "after"
        else .lines += [$line] end
      else . end)
  | .lines;

def is_finding: test("^\\*{0,2}\\[[A-Za-z]");

def blocking_count:
  if test($bot.verdictClear; "i") then 0
  else ((match($bot.verdictCount) | .captures[0].string | tonumber) // "unknown") end;

[.[]
  | select(.user.login == ($bot.login // "github-actions[bot]"))
  | select($bot != null and (.body | test("(^|\n)<!-- \($bot.summaryMarker) -->")))]
| if length == 0 then
    {status: "missing", reviewed: null, verdict: null, blocking: "unknown", blocking_lines: [], advisory: "unknown", advisories: []}
  else
    (max_by(.updated_at // .created_at) | .body | gsub("\r"; "")) as $body
    | (($body | capture("(^|\n)\\*\\*\($bot.labels.verdict)\\*\\*:[ \t]*(?<v>[^\n]*)") | .v) // "") as $verdict
    # The workflow stamps the commit it reviewed. Only some reviews lack the stamp, and
    # for those the commit is the one the bot names itself.
    | ([$body | scan("<!-- \($bot.reviewedShaMarker): ([0-9a-f]{40}) ")[0]] | last) as $stamp
    | ($stamp // ($body | capture("(^|\n)\\*\\*\($bot.labels.reviewed)\\*\\*:[ \t]*`?(?<sha>[0-9a-f]{7,40})\\b") | .sha) // null) as $sha
    | ($body | section($bot.labels.advisory)) as $advisories
    | {
        status: (if $sha == null then "unknown" elif $head | startswith($sha) then "current" else "outdated" end),
        reviewed: $sha,
        verdict: $verdict,
        blocking: ($verdict | blocking_count),
        blocking_lines: [$body | section($bot.labels.reviewed)[] | select(is_finding)],
        advisory: ([$advisories[] | select(is_finding)] | length),
        advisories: $advisories
      }
  end
