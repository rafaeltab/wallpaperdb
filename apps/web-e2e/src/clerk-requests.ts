type Outcome = "unanswered" | "finished" | { failure: string };

/** What a page asked of Clerk, to name the request that kept Clerk from loading. */
export class ClerkRequests {
  readonly #requests = new Map<object, { url: string; outcome: Outcome }>();
  readonly #origins = new Set<string>();

  /** Forgets a page that is about to be left; its aborted requests explain nothing. */
  reset(): void {
    this.#requests.clear();
  }

  started(request: object, address: string): void {
    const { origin, pathname } = new URL(address);
    if (pathname.includes("/npm/@clerk/")) this.#origins.add(origin);
    if (!this.#origins.has(origin)) return;
    // The query string can carry a session token.
    this.#requests.set(request, {
      url: `${origin}${pathname}`,
      outcome: "unanswered",
    });
  }

  finished(request: object): void {
    this.#settle(request, "finished");
  }

  failed(request: object, failure = "unknown error"): void {
    this.#settle(request, { failure });
  }

  describe(): string {
    const problems = [...this.#requests.values()].flatMap(
      ({ url, outcome }) => {
        if (outcome === "finished") return [];
        if (outcome === "unanswered") return [`No response: ${url}`];
        return [`Failed: ${url} (${outcome.failure})`];
      },
    );
    if (problems.length > 0) return problems.join("\n");
    return this.#requests.size === 0
      ? "The page requested nothing from Clerk."
      : "Every request to Clerk was answered.";
  }

  #settle(request: object, outcome: Outcome): void {
    const known = this.#requests.get(request);
    if (known) known.outcome = outcome;
  }
}
