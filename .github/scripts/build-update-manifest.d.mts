export interface ManifestAssetInput {
  name: string;
  url: string;
  sigContent?: string;
}

export interface LatestManifestPlatform {
  url: string;
  signature: string;
}

export interface LatestManifest {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, LatestManifestPlatform>;
}

export function normalizeVersion(rawVersion: string): string;
export function isPrereleaseVersion(rawVersion: string): boolean;
export function compareSemver(rawA: string, rawB: string): number;
export function verifyVersionConsistency(params: {
  packageVersion: string;
  cargoTomlText: string;
  licenseCoreCargoTomlText?: string;
  tauriConfVersion: string;
  expectedTag?: string | null;
}): string;
export function extractChangelogSection(changelogText: string, rawVersion: string): string | null;
export function normalizeReleaseAssetUrl(rawUrl: string, releaseTag: string): string;
export function assembleLatestManifest(params: {
  version: string;
  tagName?: string | null;
  notes: string;
  pubDate?: string;
  assets: ManifestAssetInput[];
}): LatestManifest;
