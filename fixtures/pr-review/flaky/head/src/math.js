// Sample-only switch for reproducible flaky acceptance testing.
// Set PR_REVIEW_SAMPLE_ATTEMPT=2 to make attempt 2 pass; defaults to failing on attempt 1.
export function add(a, b) {
  return a + b;
}

export function unstableCheck() {
  return process.env.PR_REVIEW_SAMPLE_ATTEMPT === "2";
}
