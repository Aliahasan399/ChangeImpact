export {
  REPO_INTEL_VERSION,
  scanRepository,
  scanVirtualFiles,
  type VirtualFileInput,
} from "./scan.js";
export {
  classifyPath,
  isConfigPath,
  isTestPath,
  type PathClassification,
} from "./classify.js";
export {
  HARD_IGNORED_DIRECTORIES,
  isHardIgnoredDirectory,
  isHardIgnoredFile,
  isPathInside,
} from "./paths.js";
