export function npmRegistry(value = "https://registry.npmjs.org/") {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("Use an anonymous HTTPS npm registry URL");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.href;
}

// Change only the download location. Callers retain the lockfile's integrity check.
export function npmDownloadUrl(value, registry) {
  const url = new URL(value);
  return url.origin === "https://registry.npmjs.org"
    ? new URL(url.pathname.slice(1) + url.search, npmRegistry(registry)).href
    : value;
}

export function mirrorNpmMetadata(metadata, registry) {
  for (const manifest of [metadata, ...Object.values(metadata.versions ?? {})]) {
    if (manifest.dist?.tarball)
      manifest.dist.tarball = npmDownloadUrl(manifest.dist.tarball, registry);
  }
  return metadata;
}
