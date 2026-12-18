export interface ExternalResearchQueryResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly retrievedAt: string;
  readonly publishedAt: string | null;
}

export interface ExternalResearchProvider {
  readonly name: string;
  isConfigured(): boolean;
  search(
    query: string,
    options?: { readonly signal?: AbortSignal; readonly maxResults?: number }
  ): Promise<readonly ExternalResearchQueryResult[]>;
}

/**
 * Default local-first provider: returns no external network results and never
 * makes internet access mandatory for local coding investigations.
 */
export class DisabledExternalResearchProvider implements ExternalResearchProvider {
  readonly name = "disabled";

  isConfigured(): boolean {
    return false;
  }

  async search(): Promise<readonly ExternalResearchQueryResult[]> {
    return [];
  }
}
