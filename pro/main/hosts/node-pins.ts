/**
 * The Node runtime double0 installs on a host for its remote daemon.
 * Pure - versions, URLs and the
 * sha256 of every tarball, read off nodejs.org's `SHASUMS256.txt` for the
 * pinned version and baked into the app. A download (on the host, or relayed
 * from the laptop) is accepted only when its sha256 is the pin.
 *
 * The version is the newest LTS the pty package allows
 * (`@homebridge/node-pty-prebuilt-multiarch` 0.13.1: `engines` >=18 <25), so
 * its Node ABI (`process.versions.modules`) is one the package ships a Linux
 * prebuild for. Bumping the pin is a release-notes item.
 */
export const NODE_VERSION = 'v24.22.2';
/** `process.versions.modules` of NODE_VERSION - the pty prebuild the runtime pushes. */
export const NODE_ABI = 137;

/** The platform-arch pairs a host may be (Windows hosts are not supported). */
export const NODE_PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'] as const;
export type NodePlatform = (typeof NODE_PLATFORMS)[number];

/** Archive formats: xz when the host has `xz`, gzip always works with `tar`. */
export type NodeArchive = 'tar.xz' | 'tar.gz';

/** sha256 per platform and archive, from https://nodejs.org/dist/v24.22.2/SHASUMS256.txt */
const SHA256: Record<NodePlatform, Record<NodeArchive, string>> = {
  'linux-x64': {
    'tar.xz': '48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75',
    'tar.gz': '361718c444e49af2ca5a110c83ba6a8901143f23ab285ebbef0341f391f482a9',
  },
  'linux-arm64': {
    'tar.xz': 'eb187837a2230d4047161ac0be008584e16b46f726e9c9490ee35dc6b17d9ba8',
    'tar.gz': '95c264150aceb7f3437a29fd6984924f5f8d1511ea3cbd6c508b83f6c555dae2',
  },
  'darwin-x64': {
    'tar.xz': '6965578fd823e72c1b5387f5ab84cb25368f886e02eb8779e6f0fce6b91c27b7',
    'tar.gz': 'd5e336d588c45be0c37dbd52cc29895593009ca4997a77a1fd02815131ed0e52',
  },
  'darwin-arm64': {
    'tar.xz': '1f5ac075be50bed4780ea3be19a007fda95ea4d527d28d76d0b91de47d915115',
    'tar.gz': 'aa9549349e47dffaa42dcf95d6e06ade8c4bdafc980979883b88767670df385a',
  },
};

export type NodePin = {
  version: string;
  platform: NodePlatform;
  archive: NodeArchive;
  /** `node-v24.x.y-linux-x64` - the folder the tarball unpacks to. */
  dirName: string;
  fileName: string;
  url: string;
  sha256: string;
};

export function isNodePlatform(value: string): value is NodePlatform {
  return (NODE_PLATFORMS as readonly string[]).includes(value);
}

/** The pinned tarball for a platform, or null for one double0 does not offer. */
export function nodePin(platform: string, archive: NodeArchive = 'tar.xz'): NodePin | null {
  if (!isNodePlatform(platform)) return null;
  const dirName = `node-${NODE_VERSION}-${platform}`;
  const fileName = `${dirName}.${archive}`;
  return {
    version: NODE_VERSION,
    platform,
    archive,
    dirName,
    fileName,
    url: `https://nodejs.org/dist/${NODE_VERSION}/${fileName}`,
    sha256: SHA256[platform][archive],
  };
}

/**
 * Whether a host's own Node may run the daemon (the "Use the
 * server's own Node" switch): 18 ≤ major < 25 and an ABI the shipped pty
 * prebuilds cover. Null when accepted, else the reason shown on the switch.
 */
export const SUPPORTED_ABIS = [108, 115, 127, 137] as const;

export function installedNodeProblem(version: string | null, abi: number | null): string | null {
  if (!version) return 'No node found on the server';
  const m = /^v?(\d+)\./.exec(version);
  const major = m ? Number.parseInt(m[1], 10) : NaN;
  if (!Number.isFinite(major) || major < 18 || major >= 25) {
    return `The server's node ${version} is not supported (18 to 24 are)`;
  }
  if (abi === null || !(SUPPORTED_ABIS as readonly number[]).includes(abi)) {
    return `The server's node ${version} has no matching terminal build`;
  }
  return null;
}
