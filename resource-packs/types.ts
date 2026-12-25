export type PackKind = "persona" | "sticker";

export interface PackSource {
  id: string;
  name: string;
  repo: string;
  indexUrl: string;
  mirror: string;
  builtin: boolean;
}

export interface PackSourceInput {
  name?: string;
  repo?: string;
  indexUrl?: string;
  mirror?: string;
}

export interface ResourcePack {
  sourceId: string;
  sourceName: string;
  id: string;
  kind: PackKind;
  title: string;
  description: string;
  tags: string[];
  license: string;
  version: string;
  url: string;
  sha256: string;
  size: number;
  avatar?: string;
  compatibility?: { minChatVersion?: string };
}

export interface InstalledPack {
  sourceId: string;
  sourceName: string;
  id: string;
  kind: PackKind;
  version: string;
  sha256: string;
  installedAt: number;
  sourceRepository: string;
  sourceIndexUrl: string;
}

export interface PackCatalogError {
  sourceId: string;
  sourceName: string;
  message: string;
}

export interface PackCatalog {
  packs: ResourcePack[];
  errors: PackCatalogError[];
}
