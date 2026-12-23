#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "httpx",
# ]
# ///

"""
Script to fetch PR comments from GitHub using GitHub API.
Filters out GitHub Actions bot comments that carry no review, and what `prComments` of
marvel/repo.json lists. Also ignores passed review comments
(those containing "**PASSED**" or "PASSED - No blocking findings").

Outputs structured JSON with:
- PR context (number, title, author)
- Raw comment data (body, highlighted_code)
- Extracted fields (severity, confidence, finding_type, etc.) when parseable
- Summary statistics for pattern analysis

Usage: python get_pr_comments.py [num_prs] [-o OUTPUT]
Example: python get_pr_comments.py 20 -o comments.json
Default: 50 PRs, output to stdout
"""

import argparse
import asyncio
import json
import os
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path
from typing import Any


def get_repo_info() -> tuple[str, str]:
    """Get repository owner and name using gh CLI."""
    try:
        owner = subprocess.check_output(
            ["gh", "repo", "view", "--json", "owner", "--jq", ".owner.login"],
            text=True,
        ).strip()
        name = subprocess.check_output(
            ["gh", "repo", "view", "--json", "name", "--jq", ".name"],
            text=True,
        ).strip()
        return owner, name
    except subprocess.CalledProcessError as e:
        print(f"Error: Could not determine repository info: {e}", file=sys.stderr)
        sys.exit(1)


def get_gh_token() -> str:
    """Get GitHub token from gh CLI."""
    try:
        token = subprocess.check_output(
            ["gh", "auth", "token"],
            text=True,
        ).strip()
        return token
    except subprocess.CalledProcessError:
        print("Error: Could not get GitHub token. Please run 'gh auth login'", file=sys.stderr)
        sys.exit(1)


def read_settings() -> dict[str, Any]:
    """marvel/repo.json, or nothing when it cannot be read: every setting used here is optional."""
    try:
        default = Path(__file__).resolve().parents[2] / "repo.json"
        return json.loads(Path(os.environ.get("MARVEL_REPO_CONFIG") or default).read_text())
    except (OSError, ValueError):
        return {}


SETTINGS = read_settings()
REVIEW_BOT = SETTINGS.get("reviewBot") or {}
REVIEW_BOT_LOGIN = REVIEW_BOT.get("login", "github-actions[bot]").lower()
SUMMARY_MARKER_NAME = REVIEW_BOT.get("summaryMarker")
REVIEW_SUMMARY_MARKER = f"<!-- {SUMMARY_MARKER_NAME} -->" if SUMMARY_MARKER_NAME else None
REVIEW_BOT_MARKERS = [
    name
    for key, value in REVIEW_BOT.items()
    if "Marker" in key
    for name in (value if isinstance(value, list) else [value])
]
# Matches nothing when there is none, so the lookahead that uses it refuses no title.
REPORT_HEADINGS = "|".join(re.escape(name) for name in REVIEW_BOT.get("headings", [])) or r"(?!)"
PR_COMMENTS = SETTINGS.get("prComments") or {}
SEVERITY_FIELD = re.compile(r"\*\*Severity\*\*:\s*(?:HIGH|MEDIUM|LOW)\b", re.IGNORECASE)


def has_review_structure(body: str) -> bool:
    if REVIEW_SUMMARY_MARKER and body.lstrip().startswith(REVIEW_SUMMARY_MARKER):
        return True
    return bool(SEVERITY_FIELD.search(body))


def contains_any(text: str, setting: str) -> bool:
    lowered = text.lower()
    return any(term.lower() in lowered for term in PR_COMMENTS.get(setting, []))


def is_bot_comment(author: str, body: str) -> bool:
    """Check if comment is from bots we want to ignore."""
    author_lower = author.lower()
    if contains_any(author, "ignoreAuthors"):
        return True

    # The bot's account can be github-actions[bot], which also posts unrelated CI
    # traffic, so the body decides: dropping the login outright would hide
    # every review finding.
    if author_lower == REVIEW_BOT_LOGIN:
        return not has_review_structure(body)

    return contains_any(body, "ignoreBodies")


def is_passed_comment(body: str) -> bool:
    """Check if comment indicates a passing review (no actionable feedback)."""
    return "**PASSED**" in body or "PASSED - No blocking findings" in body


def extract_highlighted_code(diff_hunk: str, max_lines: int = 10) -> str | None:
    """Extract highlighted code from diff, up to max_lines."""
    if not diff_hunk:
        return None

    lines = diff_hunk.split("\n")
    code_lines = []

    for line in lines:
        if len(code_lines) >= max_lines:
            break

        # Skip diff headers
        if (
            line.startswith("@@")
            or line.startswith("diff ")
            or line.startswith("index ")
            or line.startswith("+++")
            or line.startswith("---")
        ):
            continue

        # Include added, removed, and context lines
        if line and line[0] in ["+", "-", " "]:
            code_lines.append(line)

    return "\n".join(code_lines) if code_lines else None


def extract_structured_fields(body: str, comment_author: str = "") -> dict[str, Any]:
    """
    Best-effort extraction of structured fields from comment body.
    Returns dict with extracted fields (None if not found).
    """
    extracted: dict[str, Any] = {
        "reviewer_type": None,
        "category": None,
        "finding_type": None,
        "severity": None,
        "confidence": None,
        "file_path": None,
        "line_range": None,
        "title": None,
    }

    # Reviewer type detection - check author first (most reliable), then body text
    author_lower = comment_author.lower()
    if (
        "claude" in author_lower
        or "Claude Code Review" in body
        or any(name in body for name in REVIEW_BOT_MARKERS)
    ):
        extracted["reviewer_type"] = "claude-code-review"

    # Finding type - look for [TYPE] patterns or infer from common issue descriptions
    # Ordered by specificity (most specific first)
    finding_type_patterns = [
        r"\*\*\[([A-Z_]+)\]\*\*",  # **[NULL_DEREF]**
        r"###\s*#?\s*[🔴🟡🟢⚠️\d\.\s]*(?:HIGH|MEDIUM|LOW)?:?\s*([A-Z][A-Z_]+)",  # ### 🔴 HIGH: NULL_DEREF or ### 1. SSRF
        r"\*\*([A-Z_]+)\*\*\s*[—\-]",  # **NULL_DEREF** —
        r"#+\s*\d+\.\s+([A-Z_]+)\s*[-—]",  # # 1. SSRF - description
    ]
    for pattern in finding_type_patterns:
        match = re.search(pattern, body)
        if match:
            finding_type = match.group(1).strip()
            # Normalize: take first word if space-separated
            finding_type = finding_type.split()[0] if " " in finding_type else finding_type
            # Skip generic words that aren't finding types
            if finding_type not in ("PASSED", "FAILED", "HIGH", "MEDIUM", "LOW", "PR", "NO"):
                extracted["finding_type"] = finding_type
                break

    # If no explicit finding type, infer from common issue patterns in title/description
    if not extracted["finding_type"]:
        body_lower = body.lower()
        inferred_types = [
            # Security issues
            (r"ssrf|server.?side request forgery", "SSRF"),
            (r"xss|cross.?site scripting", "XSS"),
            (r"sql injection|sqli", "SQL_INJECTION"),
            (r"auth(?:entication|orization)?\s+bypass", "AUTH_BYPASS"),
            (r"command injection|shell injection", "COMMAND_INJECTION"),
            # Correctness issues
            (r"null\s*(?:pointer|deref|reference)|cannot read.+(?:undefined|null)", "NULL_DEREF"),
            (r"race condition|concurrent|data race", "RACE_CONDITION"),
            (r"resource leak|memory leak|connection leak|not closed", "RESOURCE_LEAK"),
            (r"infinite loop|stack overflow|recursion", "INFINITE_LOOP"),
            (r"off.?by.?one|bounds|index out of", "BOUNDS_ERROR"),
            (r"logic error|incorrect (?:logic|behavior)|wrong (?:result|output)", "LOGIC_ERROR"),
            (r"type error|type mismatch|unexpected type", "TYPE_ERROR"),
            # React/Frontend issues
            (r"stale closure|stale state|closure over", "STALE_CLOSURE"),
            (r"missing dependency|dependency array|useEffect dep", "MISSING_DEPENDENCY"),
            (r"duplicate key|key warning|same key", "DUPLICATE_KEY"),
            (r"optimistic update.+(?:not|fail)|rollback", "OPTIMISTIC_UPDATE"),
            # API issues
            (r"missing (?:validation|response.?model)|unvalidated", "MISSING_VALIDATION"),
            (r"(?:api|endpoint) (?:error|failure|missing)", "API_ERROR"),
            # Testing issues
            (r"incomplete mock|missing mock|mock.+missing", "INCOMPLETE_MOCK"),
            (r"flaky test|test.+(?:flaky|intermittent)", "FLAKY_TEST"),
            (r"missing (?:test|assertion)|not tested", "MISSING_TEST"),
        ]
        for pattern, finding_type in inferred_types:
            if re.search(pattern, body_lower):
                extracted["finding_type"] = finding_type
                break

    # Severity - multiple formats (ordered by specificity)
    severity_patterns = [
        r"\*\*Severity\*\*:?\s*:?\s*(HIGH|MEDIUM|LOW|Critical)",  # **Severity**: HIGH
        r"\*\*(High|Medium|Low)\s+Severity\*\*",  # **Medium Severity**
        r"#{2,4}\s*(?:\d+\.)?\s*(High|Medium|Low)\s+Severity",  # #### Medium Severity
        r"\|\s*(HIGH|MEDIUM|LOW|Critical)\s*\|",  # | HIGH | in tables
        r"(HIGH|MEDIUM|LOW)\s+[Ss]everity",  # HIGH Severity
        r"[Ss]everity:?\s*(HIGH|MEDIUM|LOW)",  # Severity: HIGH
    ]
    for pattern in severity_patterns:
        match = re.search(pattern, body, re.IGNORECASE)
        if match:
            severity = match.group(1).upper()
            # Normalize
            if severity == "CRITICAL":
                severity = "HIGH"
            extracted["severity"] = severity
            break

    # Confidence - multiple formats
    confidence_patterns = [
        r"\*\*Confidence\*\*:?\s*:?\s*(HIGH|MEDIUM|LOW)",
        r"[Cc]onfidence:?\s*(HIGH|MEDIUM|LOW)",
        r"\|\s*(HIGH|MEDIUM|LOW)\s+confidence",  # table format
    ]
    for pattern in confidence_patterns:
        match = re.search(pattern, body, re.IGNORECASE)
        if match:
            extracted["confidence"] = match.group(1).upper()
            break

    # Category - from "Found by", section headers, or tables
    category_patterns = [
        r"[Ff]ound\s+by\*?\*?:?\s*(Security|Correctness|Framework|Testing)",  # Found by: Security
        r"(Security|Correctness|Framework|Testing)\s+Review(?:er)?",  # Security Reviewer
        r"#{2,4}\s*#?\s*(Security|Correctness|Framework|Testing)\s+(?:Review|Analysis)",  # ## Security Review
        r"\*\*(Security|Correctness|Framework|Testing)\*\*",  # **Security**
        r"\|\s*(Security|Correctness|Framework|Testing)\s*\|",  # | Security | in tables
    ]
    for pattern in category_patterns:
        match = re.search(pattern, body, re.IGNORECASE)
        if match:
            extracted["category"] = match.group(1).lower()
            break

    # File path and line range - multiple formats (ordered by specificity)
    location_patterns = [
        # **Location**: `file.py:123-456` or **Location**: file.py:123
        r"\*\*Location\*\*:?\s*[`\"]?([^\s`\"]+\.(?:py|ts|js|tsx|jsx|go|rs|java)):(\d+(?:-\d+)?)",
        # path/to/file.py#L123-L456 (GitHub format)
        r"([\w_/]+\.(?:py|ts|js|tsx|jsx|go|rs|java))#L(\d+)(?:-L(\d+))?",
        # `file.py:123-456` (backticks)
        r"`([^`\s]+\.(?:py|ts|js|tsx|jsx|go|rs|java)):(\d+(?:-\d+)?)`",
        # file.py:123-456 (plain, but must have line number)
        r"(?:^|[\s\(])([a-zA-Z_][\w_]*\.(?:py|ts|js|tsx|jsx)):(\d+(?:-\d+)?)",
    ]
    for pattern in location_patterns:
        match = re.search(pattern, body)
        if match:
            file_path = match.group(1)
            # Extract just filename from full paths
            if "/" in file_path:
                file_path = file_path.split("/")[-1]
            extracted["file_path"] = file_path
            # group(1) matched above, so lastindex is at least 1
            groups = match.lastindex or 0
            if groups >= 2 and match.group(2):
                if groups >= 3 and match.group(3):
                    # GitHub format: L123-L456
                    extracted["line_range"] = f"{match.group(2)}-{match.group(3)}"
                else:
                    extracted["line_range"] = match.group(2)
            break

    # Title - extract from common patterns (ordered by specificity)
    title_patterns = [
        # **[NULL_DEREF]** — Title here (most specific - after finding type marker)
        r"\*\*\[[A-Z_]+\]\*\*\s*[—\-]+\s*([^\n]+)",
        # ### Title with emoji but not section headers: the words reports open one with, and this repository's own
        r"###\s*[🔴🟡🟢⚠️\s]*(?!Quality|Findings|Files|Review|Specialist|Recommend|"
        + REPORT_HEADINGS
        + r")([A-Z][^\n]{10,80})",
        # ### 🔴 HIGH: TYPE in file — but extract meaningful part
        r"###\s*#?\s*[🔴🟡🟢⚠️\d\.\s]*(?:HIGH|MEDIUM|LOW)?:?\s*[A-Z_]+\s+(?:in\s+)?([^\n—\-]+)",
        # **Title Here** (Severity) - title before severity marker
        r"\*\*([^*\n]{10,60})\*\*\s*\([^)]*[Ss]everity",
    ]
    for pattern in title_patterns:
        match = re.search(pattern, body)
        if match:
            title = match.group(1).strip()
            # Clean up common prefixes/suffixes
            title = re.sub(r"^\*+|\*+$", "", title)  # Remove asterisks
            title = re.sub(r"\s*[—\-]+\s*$", "", title)  # Remove trailing dashes
            title = re.sub(r"^[—\-]+\s*", "", title)  # Remove leading dashes
            # Skip generic section headers and metadata
            skip_patterns = (
                *REVIEW_BOT.get("headings", []),
                "Summary",
                "Notes",
                "Medium Severity (",
                "High Severity (",
                "Low Severity (",
                "Architecture",
                "Highlights",
                "Details",
                "Overview",
            )
            # Also skip titles that are just severity labels or PR references
            if (
                title
                and len(title) > 8
                and not any(title.startswith(s) for s in skip_patterns)
                and not re.match(r"^(PR\s*#?\d+|High|Medium|Low|Critical)\b", title, re.IGNORECASE)
            ):
                extracted["title"] = title[:120]  # Cap length
                break

    return extracted


def compute_extraction_quality(extracted: dict[str, Any]) -> str:
    """Rate how much we could extract: full, partial, minimal."""
    filled = sum(1 for v in extracted.values() if v is not None)
    if filled >= 5:
        return "full"
    elif filled >= 2:
        return "partial"
    return "minimal"


def compute_summary(comments: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute summary statistics from all comments."""
    categories: Counter[str] = Counter()
    severities: Counter[str] = Counter()
    finding_types: Counter[str] = Counter()
    files: Counter[str] = Counter()
    reviewers: Counter[str] = Counter()
    extraction_quality: Counter[str] = Counter()

    for comment in comments:
        extracted = comment.get("extracted", {})
        extraction_quality[comment.get("extraction_quality", "minimal")] += 1

        if extracted.get("category"):
            categories[extracted["category"]] += 1
        if extracted.get("severity"):
            severities[extracted["severity"]] += 1
        if extracted.get("finding_type"):
            finding_types[extracted["finding_type"]] += 1
        if extracted.get("file_path"):
            files[extracted["file_path"]] += 1
        if extracted.get("reviewer_type"):
            reviewers[extracted["reviewer_type"]] += 1

    return {
        "total_comments": len(comments),
        "by_category": dict(categories.most_common()),
        "by_severity": dict(severities.most_common()),
        "by_finding_type": dict(finding_types.most_common(20)),
        "by_reviewer": dict(reviewers.most_common()),
        "top_files": dict(files.most_common(10)),
        "extraction_quality": dict(extraction_quality.most_common()),
    }


async def fetch_pr_comments(
    client: Any,
    repo_owner: str,
    repo_name: str,
    pr_number: int,
    pr_title: str,
    pr_author: str,
    pr_index: int,
    total_prs: int,
) -> list[dict[str, Any]]:
    """Fetch all comments for a single PR asynchronously."""
    if contains_any(pr_title, "skipTitles"):
        print(f"Skipping PR #{pr_number} ({pr_index}/{total_prs}): {pr_title}", file=sys.stderr)
        return []

    print(f"Processing PR #{pr_number} ({pr_index}/{total_prs}): {pr_title}", file=sys.stderr)

    # Fetch all comment types in parallel
    issue_comments_task = client.get(
        f"https://api.github.com/repos/{repo_owner}/{repo_name}/issues/{pr_number}/comments",
        params={"per_page": 100},
    )
    review_comments_task = client.get(
        f"https://api.github.com/repos/{repo_owner}/{repo_name}/pulls/{pr_number}/comments",
        params={"per_page": 100},
    )
    reviews_task = client.get(
        f"https://api.github.com/repos/{repo_owner}/{repo_name}/pulls/{pr_number}/reviews",
        params={"per_page": 100},
    )

    # Wait for all responses
    issue_resp, review_comments_resp, reviews_resp = await asyncio.gather(
        issue_comments_task,
        review_comments_task,
        reviews_task,
    )

    issue_resp.raise_for_status()
    review_comments_resp.raise_for_status()
    reviews_resp.raise_for_status()

    all_comments = []

    def build_comment(
        author: str,
        body: str,
        highlighted_code: str | None,
        comment_type: str,
    ) -> dict[str, Any]:
        """Build a structured comment dict."""
        extracted = extract_structured_fields(body, comment_author=author)
        return {
            # PR context
            "pr_number": pr_number,
            "pr_title": pr_title,
            "pr_author": pr_author,
            # Comment metadata
            "comment_author": author,
            "comment_type": comment_type,
            # Raw data (always present)
            "body": body,
            "highlighted_code": highlighted_code,
            # Extracted fields (null if not parseable)
            "extracted": extracted,
            "extraction_quality": compute_extraction_quality(extracted),
        }

    # Process issue comments
    issue_comments = issue_resp.json()
    for comment in issue_comments:
        author = (comment.get("user") or {}).get("login", "")
        body = comment.get("body", "")

        if not is_bot_comment(author, body) and not is_passed_comment(body):
            all_comments.append(build_comment(author, body, None, "issue_comment"))

    # Process review comments (these have code context)
    review_comments = review_comments_resp.json()
    for comment in review_comments:
        author = (comment.get("user") or {}).get("login", "")
        body = comment.get("body", "")
        diff_hunk = comment.get("diff_hunk", "")

        if not is_bot_comment(author, body) and not is_passed_comment(body):
            highlighted_code = extract_highlighted_code(diff_hunk)
            all_comments.append(build_comment(author, body, highlighted_code, "review_comment"))

    # Process review comments from reviews
    reviews = reviews_resp.json()
    for review in reviews:
        author = (review.get("user") or {}).get("login", "")
        body = review.get("body", "")

        if body and not is_bot_comment(author, body) and not is_passed_comment(body):
            all_comments.append(build_comment(author, body, None, "review"))

    return all_comments


async def main():
    """Main entry point."""
    parser = argparse.ArgumentParser(
        description="Fetch PR comments from GitHub, filtering out bot comments."
    )
    parser.add_argument(
        "num_prs", type=int, nargs="?", default=50, help="Number of PRs to fetch (default: 50)"
    )
    parser.add_argument("-o", "--output", type=str, help="Output file path (default: stdout)")

    args = parser.parse_args()

    if args.num_prs < 1:
        print("Error: Number of PRs must be a positive integer.", file=sys.stderr)
        sys.exit(1)

    num_prs = args.num_prs

    # Get repository information
    repo_owner, repo_name = get_repo_info()
    gh_token = get_gh_token()

    # Get PRs using gh CLI (it's simpler and handles auth well)
    print(f"Fetching {num_prs} most recent PRs...", file=sys.stderr)
    try:
        prs_json = subprocess.check_output(  # noqa: ASYNC221 - runs before any task starts
            [
                "gh",
                "pr",
                "list",
                "--repo",
                f"{repo_owner}/{repo_name}",
                "--state",
                "all",
                "--limit",
                str(num_prs),
                "--json",
                "number,title,author,state,url,updatedAt",
            ],
            text=True,
        )
        prs = json.loads(prs_json)
        # Sort by most recent
        prs = sorted(prs, key=lambda x: x["updatedAt"], reverse=True)
    except subprocess.CalledProcessError as e:
        print(f"Error fetching PRs: {e}", file=sys.stderr)
        sys.exit(1)

    total_prs = len(prs)

    # Use httpx for async HTTP requests
    import httpx

    # Limit concurrent PR processing to avoid overwhelming DNS/connections
    semaphore = asyncio.Semaphore(20)

    async def rate_limited_fetch(*args, **kwargs):
        async with semaphore:
            return await fetch_pr_comments(*args, **kwargs)

    async with httpx.AsyncClient(
        headers={
            "Authorization": f"Bearer {gh_token}",
            "Accept": "application/vnd.github.v3+json",
        },
        timeout=30.0,
    ) as client:
        # Process all PRs with limited concurrency
        tasks = [
            rate_limited_fetch(
                client,
                repo_owner,
                repo_name,
                pr["number"],
                pr["title"],
                (pr.get("author") or {}).get("login", "unknown"),
                idx + 1,
                total_prs,
            )
            for idx, pr in enumerate(prs)
        ]

        # Gather all results
        results = await asyncio.gather(*tasks)

    # Flatten all comments into a single list
    all_comments = []
    for comments in results:
        all_comments.extend(comments)

    # Compute summary statistics
    summary = compute_summary(all_comments)

    # Output final JSON structure
    output = {
        "metadata": {
            "repository": f"{repo_owner}/{repo_name}",
            "prs_analyzed": total_prs,
        },
        "summary": summary,
        "comments": all_comments,
    }
    json_output = json.dumps(output, indent=2)

    # Write to file or stdout
    if args.output:
        with open(args.output, "w") as f:
            f.write(json_output)
        print(f"Comments written to {args.output}", file=sys.stderr)
    else:
        print(json_output)


if __name__ == "__main__":
    asyncio.run(main())
