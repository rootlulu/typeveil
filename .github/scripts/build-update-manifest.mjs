import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const REQUIRED_PLATFORMS = [
  'darwin-aarch64',
  'darwin-x86_64',
  'windows-x86_64',
  'linux-x86_64',
];

export function normalizeVersion(rawVersion) {
  const cleaned = String(rawVersion ?? '').trim().replace(/^v/, '');
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(`Invalid semantic version: "${rawVersion}"`);
  }
  return cleaned;
}

export function isPrereleaseVersion(rawVersion) {
  const match = SEMVER_RE.exec(normalizeVersion(rawVersion));
  return Boolean(match?.[4]);
}

export function compareSemver(rawA, rawB) {
  const a = SEMVER_RE.exec(normalizeVersion(rawA));
  const b = SEMVER_RE.exec(normalizeVersion(rawB));
  for (let i = 1; i <= 3; i++) {
    const diff = BigInt(a[i]) - BigInt(b[i]);
    if (diff !== 0n) return diff > 0n ? 1 : -1;
  }
  const preA = a[4] ?? null;
  const preB = b[4] ?? null;
  if (preA === preB) return 0;
  if (preA === null) return 1;
  if (preB === null) return -1;
  const partsA = preA.split('.');
  const partsB = preB.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    if (i >= partsA.length) return -1;
    if (i >= partsB.length) return 1;
    const segA = partsA[i];
    const segB = partsB[i];
    if (segA === segB) continue;
    const numA = /^\d+$/.test(segA);
    const numB = /^\d+$/.test(segB);
    if (numA && numB) {
      const diff = BigInt(segA) - BigInt(segB);
      if (diff !== 0n) return diff > 0n ? 1 : -1;
      continue;
    }
    if (numA !== numB) return numA ? -1 : 1;
    return segA < segB ? -1 : 1;
  }
  return 0;
}

export function verifyVersionConsistency({
  packageVersion,
  cargoTomlText,
  licenseCoreCargoTomlText,
  tauriConfVersion,
  expectedTag,
}) {
  const pkgVer = normalizeVersion(packageVersion);
  const tauriVer = normalizeVersion(tauriConfVersion);
  const cargoMatch = /\[package\][\s\S]*?^\s*version\s*=\s*"([^"]+)"/m.exec(
    String(cargoTomlText ?? ''),
  );
  if (!cargoMatch) {
    throw new Error('Could not locate [package] version in src-tauri/Cargo.toml');
  }
  const cargoVer = normalizeVersion(cargoMatch[1]);

  if (pkgVer !== tauriVer || pkgVer !== cargoVer) {
    throw new Error(
      `Version mismatch across configs: package.json=${pkgVer}, Cargo.toml=${cargoVer}, tauri.conf.json=${tauriVer}`,
    );
  }

  if (licenseCoreCargoTomlText !== undefined) {
    const licenseMatch = /\[package\][\s\S]*?^\s*version\s*=\s*"([^"]+)"/m.exec(
      String(licenseCoreCargoTomlText ?? ''),
    );
    if (!licenseMatch) {
      throw new Error('Could not locate [package] version in crates/license-core/Cargo.toml');
    }
    const licenseVer = normalizeVersion(licenseMatch[1]);
    if (licenseVer !== pkgVer) {
      throw new Error(
        `Version mismatch across configs: package.json=${pkgVer}, crates/license-core/Cargo.toml=${licenseVer}`,
      );
    }
  }

  if (expectedTag) {
    const tagVer = normalizeVersion(expectedTag);
    if (tagVer !== pkgVer) {
      throw new Error(
        `Git tag "${expectedTag}" (${tagVer}) does not match project version "${pkgVer}"`,
      );
    }
  }

  return pkgVer;
}

export function extractChangelogSection(changelogText, rawVersion) {
  const ver = normalizeVersion(rawVersion);
  const lines = String(changelogText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const escaped = ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const targetHeadingRe = new RegExp(
    `^##\\s+(?:\\[?v?${escaped}\\]?)(?:\\s+[-—(].*|\\s*)$`,
    'i',
  );
  const anyH2Re = /^##\s+\S/;

  let startIdx = -1;
  let endIdx = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (startIdx === -1) {
      if (targetHeadingRe.test(lines[i].trim())) {
        startIdx = i + 1;
      }
    } else if (anyH2Re.test(lines[i].trim())) {
      endIdx = i;
      break;
    }
  }

  if (startIdx === -1) return null;
  const body = lines.slice(startIdx, endIdx).join('\n').trim();
  return body.length > 0 ? body : null;
}

export function normalizeReleaseAssetUrl(rawUrl, releaseTag) {
  const url = String(rawUrl ?? '').trim();
  const tag = String(releaseTag ?? '').trim();
  if (!url || !tag) return url;
  return url.replace(
    /(\/releases\/download\/)untagged-[^/]+(\/)/,
    `$1${encodeURIComponent(tag)}$2`,
  );
}

export function assembleLatestManifest({ version, tagName, notes, pubDate, assets }) {
  const cleanVersion = normalizeVersion(version);
  const releaseTag = String(tagName ?? '').trim() || `v${cleanVersion}`;
  const cleanNotes = String(notes ?? '').replace(/\r\n?/g, '\n').trim();
  if (!cleanNotes) {
    throw new Error('Release notes cannot be empty when assembling latest.json');
  }

  const isoDate = pubDate ? new Date(pubDate).toISOString() : new Date().toISOString();
  if (Number.isNaN(Date.parse(isoDate))) {
    throw new Error(`Invalid pubDate: "${pubDate}"`);
  }

  const list = Array.isArray(assets) ? assets : [];
  const sigByAssetName = new Map();
  for (const item of list) {
    if (typeof item?.name === 'string' && item.name.endsWith('.sig')) {
      const targetName = item.name.slice(0, -4);
      const sigText = String(item.sigContent ?? '').trim();
      if (sigText) {
        sigByAssetName.set(targetName, sigText);
      }
    }
  }

  const platforms = {};
  const assignPlatform = (key, url, signature, assetName) => {
    if (platforms[key]) {
      throw new Error(`Duplicate updater artifact matched for platform "${key}" (${assetName})`);
    }
    if (typeof url !== 'string' || !url.startsWith('https://')) {
      throw new Error(`Updater download URL for "${key}" must use HTTPS: "${url}"`);
    }
    if (!signature) {
      throw new Error(`Missing .sig content for updater artifact "${assetName}"`);
    }
    platforms[key] = { url, signature };
  };

  for (const item of list) {
    const name = String(item?.name ?? '');
    if (!name || name.endsWith('.sig')) continue;
    const sig = sigByAssetName.get(name);
    if (!sig) continue;
    const downloadUrl = normalizeReleaseAssetUrl(item.url, releaseTag);

    if (name.endsWith('.app.tar.gz')) {
      assignPlatform('darwin-aarch64', downloadUrl, sig, name);
      assignPlatform('darwin-x86_64', downloadUrl, sig, name);
    } else if (/(-setup\.exe|\.nsis\.zip)$/i.test(name)) {
      assignPlatform('windows-x86_64', downloadUrl, sig, name);
    } else if (/\.AppImage(?:\.tar\.gz)?$/i.test(name)) {
      assignPlatform('linux-x86_64', downloadUrl, sig, name);
    }
  }

  const missing = REQUIRED_PLATFORMS.filter((key) => !platforms[key]);
  if (missing.length > 0) {
    throw new Error(
      `Incomplete updater platforms in latest.json (missing: ${missing.join(', ')})`,
    );
  }

  return {
    version: cleanVersion,
    notes: cleanNotes,
    pub_date: isoDate,
    platforms,
  };
}

async function ghRequest(apiBase, token, endpoint, options = {}) {
  const url = endpoint.startsWith('http') ? endpoint : `${apiBase}${endpoint}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.headers ?? {}),
    },
  });
  return res;
}

function appendGithubOutput(key, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  fs.appendFileSync(outPath, `${key}=${String(value)}\n`, 'utf8');
}

async function runPrepareCli(rootDir) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com';
  if (!token || !repo) {
    throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required');
  }
  if (!process.env.TAURI_SIGNING_PRIVATE_KEY?.trim()) {
    throw new Error(
      'Missing TAURI_SIGNING_PRIVATE_KEY secret. Configure it in GitHub Actions Secrets before building updater releases.',
    );
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'src-tauri/tauri.conf.json'), 'utf8'),
  );
  const cargoToml = fs.readFileSync(path.join(rootDir, 'src-tauri/Cargo.toml'), 'utf8');
  const licenseCoreCargoToml = fs.readFileSync(
    path.join(rootDir, 'crates/license-core/Cargo.toml'),
    'utf8',
  );
  const refName = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : null;

  const version = verifyVersionConsistency({
    packageVersion: pkg.version,
    cargoTomlText: cargoToml,
    licenseCoreCargoTomlText: licenseCoreCargoToml,
    tauriConfVersion: tauriConf.version,
    expectedTag: refName,
  });
  const tagName = `v${version}`;
  const isPrerelease = isPrereleaseVersion(version);

  let notes = null;
  const changelogPath = path.join(rootDir, 'CHANGELOG.md');
  if (fs.existsSync(changelogPath)) {
    notes = extractChangelogSection(fs.readFileSync(changelogPath, 'utf8'), version);
  }

  if (!notes) {
    const genRes = await ghRequest(
      apiBase,
      token,
      `/repos/${repo}/releases/generate-notes`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tag_name: tagName,
          target_commitish: process.env.GITHUB_SHA || 'main',
        }),
      },
    );
    if (genRes.ok) {
      const generated = await genRes.json();
      notes = String(generated.body ?? '').trim();
    }
  }
  if (!notes) {
    notes = `Typeveil ${tagName} 桌面端版本更新。`;
  }

  // Reuse an existing draft release for the same tag if present; refuse to clobber an already published release.
  let existing = null;
  for (let page = 1; page <= 20; page++) {
    const listRes = await ghRequest(
      apiBase,
      token,
      `/repos/${repo}/releases?per_page=100&page=${page}`,
    );
    if (!listRes.ok) {
      throw new Error(`Failed to list releases (page ${page}): HTTP ${listRes.status}`);
    }
    const pageReleases = await listRes.json();
    if (!Array.isArray(pageReleases) || pageReleases.length === 0) break;
    existing = pageReleases.find((r) => r.tag_name === tagName) ?? null;
    if (existing || pageReleases.length < 100) break;
  }

  let release;
  if (existing) {
    if (!existing.draft) {
      throw new Error(
        `Release "${tagName}" is already published. Bump version before creating a new release.`,
      );
    }
    const preservedBody = String(existing.body ?? '').trim() || notes;
    const patchRes = await ghRequest(
      apiBase,
      token,
      `/repos/${repo}/releases/${existing.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Typeveil ${tagName}`,
          body: preservedBody,
          draft: true,
          prerelease: isPrerelease,
        }),
      },
    );
    if (!patchRes.ok) {
      throw new Error(`Failed to update draft release ${tagName}: HTTP ${patchRes.status}`);
    }
    release = await patchRes.json();
  } else {
    const createRes = await ghRequest(apiBase, token, `/repos/${repo}/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: tagName,
        target_commitish: process.env.GITHUB_SHA || 'main',
        name: `Typeveil ${tagName}`,
        body: notes,
        draft: true,
        prerelease: isPrerelease,
      }),
    });
    if (!createRes.ok) {
      throw new Error(`Failed to create draft release ${tagName}: HTTP ${createRes.status}`);
    }
    release = await createRes.json();
  }

  appendGithubOutput('release_id', release.id);
  appendGithubOutput('tag_name', tagName);
  appendGithubOutput('version', version);
  console.log(`Prepared draft release ${tagName} (id=${release.id})`);
}

async function runPublishCli(rootDir) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const releaseId = process.env.RELEASE_ID;
  const shouldPublish = process.env.PUBLISH_RELEASE === 'true';
  const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com';

  if (!token || !repo || !releaseId) {
    throw new Error('GITHUB_TOKEN, GITHUB_REPOSITORY, and RELEASE_ID are required');
  }

  const relRes = await ghRequest(apiBase, token, `/repos/${repo}/releases/${releaseId}`);
  if (!relRes.ok) {
    throw new Error(`Failed to fetch release ${releaseId}: HTTP ${relRes.status}`);
  }
  const release = await relRes.json();
  if (!release?.draft) {
    throw new Error(
      `Refusing to mutate already-published release "${release?.tag_name ?? releaseId}".`,
    );
  }
  const version = normalizeVersion(release.tag_name);

  const hydratedAssets = [];
  for (const asset of release.assets ?? []) {
    let sigContent;
    if (asset.name.endsWith('.sig')) {
      const dlRes = await ghRequest(apiBase, token, asset.url, {
        headers: { Accept: 'application/octet-stream' },
      });
      if (!dlRes.ok) {
        throw new Error(`Failed to download signature asset ${asset.name}: HTTP ${dlRes.status}`);
      }
      sigContent = (await dlRes.text()).trim();
    }
    hydratedAssets.push({
      name: asset.name,
      url: asset.browser_download_url,
      sigContent,
    });
  }

  const manifest = assembleLatestManifest({
    version,
    tagName: release.tag_name,
    notes: release.body,
    pubDate: new Date().toISOString(),
    assets: hydratedAssets,
  });

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  fs.writeFileSync(path.join(rootDir, 'latest.json'), manifestJson, 'utf8');

  const staleLatest = (release.assets ?? []).find((a) => a.name === 'latest.json');
  if (staleLatest) {
    const delRes = await ghRequest(
      apiBase,
      token,
      `/repos/${repo}/releases/assets/${staleLatest.id}`,
      { method: 'DELETE' },
    );
    if (!delRes.ok && delRes.status !== 404) {
      throw new Error(`Failed to delete stale latest.json asset: HTTP ${delRes.status}`);
    }
  }

  const uploadBase = String(release.upload_url).replace(/\{\?name,label\}$/, '');
  const uploadRes = await ghRequest(
    apiBase,
    token,
    `${uploadBase}?name=latest.json`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(manifestJson)),
      },
      body: manifestJson,
    },
  );
  if (!uploadRes.ok) {
    throw new Error(`Failed to upload latest.json: HTTP ${uploadRes.status}`);
  }
  console.log(`Uploaded verified latest.json for v${version}`);

  if (!shouldPublish) {
    console.log(`Keeping release v${version} as draft (PUBLISH_RELEASE != true).`);
    return;
  }

  const isPrerelease = isPrereleaseVersion(version);
  if (!isPrerelease) {
    const latestRes = await ghRequest(apiBase, token, `/repos/${repo}/releases/latest`);
    if (latestRes.ok) {
      const currentLatest = await latestRes.json();
      if (
        currentLatest?.tag_name &&
        compareSemver(version, currentLatest.tag_name) < 0
      ) {
        throw new Error(
          `Refusing to promote older version v${version} over newer published latest ${currentLatest.tag_name}`,
        );
      }
    } else if (latestRes.status !== 404) {
      throw new Error(
        `Failed to query current latest release before publishing: HTTP ${latestRes.status}`,
      );
    }
  }

  const pubRes = await ghRequest(apiBase, token, `/repos/${repo}/releases/${releaseId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      draft: false,
      prerelease: isPrerelease,
      make_latest: isPrerelease ? 'false' : 'true',
    }),
  });
  if (!pubRes.ok) {
    throw new Error(`Failed to publish release v${version}: HTTP ${pubRes.status}`);
  }
  console.log(
    isPrerelease
      ? `Published Typeveil v${version} as Prerelease (stable Latest unchanged).`
      : `Published Typeveil v${version} as Latest Release.`,
  );
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  const mode = process.argv[2];
  const rootDir = process.cwd();
  const runner =
    mode === 'prepare'
      ? () => runPrepareCli(rootDir)
      : mode === 'publish'
        ? () => runPublishCli(rootDir)
        : () => Promise.reject(new Error(`Unknown subcommand "${mode}" (expected prepare|publish)`));

  runner().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
