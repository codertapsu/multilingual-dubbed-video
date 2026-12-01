// Where VideoDubber is released, and where its source lives (2026-12-01).
//
// Releases, the in-app updater's latest.json, the voice previews and the
// user-facing docs live in a public repository of their own, so the source
// repository can go private. Every release script takes its default from
// here (GH_REPO or --repo still override it).
//
// BRIDGE: installs of 0.26.0 and older ask the SOURCE repository's
// releases/latest/download/latest.json for updates. Until the source goes
// private, release-publish also publishes a small release there holding only
// that latest.json, whose download URLs point at the release repository: old
// installs update to a version that asks the release repository. Set
// BRIDGE_TO_SOURCE to false once the source repository is private.

export const RELEASE_REPO = 'codertapsu/multilingual-dubbed-video-release';
export const SOURCE_REPO = 'codertapsu/multilingual-dubbed-video';
export const BRIDGE_TO_SOURCE = true;
