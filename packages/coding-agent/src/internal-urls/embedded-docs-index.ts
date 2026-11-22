// Always null on disk. Binary and npm bundle builds replace this module in memory with a zstd file asset
// reference (scripts/generate-docs-index.ts); a source checkout reads dist/docs-index.generated.txt or docs/.

/** Path to the zstd-compressed docs index asset compiled into this build; null when running from source. */
export const embeddedDocsIndexAsset: string | null = null;
