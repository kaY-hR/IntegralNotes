import fs from "node:fs";
import path from "node:path";

const projectRoot = process.cwd();
const lockfilePath = path.join(projectRoot, "package-lock.json");
const publicNoticesPath = path.join(projectRoot, "public", "THIRD_PARTY_NOTICES.txt");
const rendererNoticesPath = path.join(projectRoot, "src", "renderer", "thirdPartyNotices.txt");
const additionalDistributedPackages = new Set(["electron"]);

const lockfile = JSON.parse(fs.readFileSync(lockfilePath, "utf8"));
const packages = lockfile.packages ?? {};

function normalizeLicense(license) {
  if (!license) {
    return "NOASSERTION";
  }

  if (typeof license === "string") {
    return license;
  }

  if (typeof license === "object" && typeof license.type === "string") {
    return license.type;
  }

  return String(license);
}

function packageNameFromLockPath(lockPath) {
  const segments = lockPath.split(/[\\/]/u);
  const nodeModulesIndex = segments.lastIndexOf("node_modules");

  if (nodeModulesIndex === -1 || nodeModulesIndex + 1 >= segments.length) {
    return null;
  }

  const first = segments[nodeModulesIndex + 1];

  if (first.startsWith("@")) {
    const second = segments[nodeModulesIndex + 2];
    return second ? `${first}/${second}` : null;
  }

  return first;
}

function readPackageJson(lockPath) {
  const packageJsonPath = path.join(projectRoot, lockPath, "package.json");

  if (!fs.existsSync(packageJsonPath)) {
    return null;
  }

  return JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
}

function hasInstalledPackage(lockPath) {
  return fs.existsSync(path.join(projectRoot, lockPath, "package.json"));
}

function findNoticeFiles(lockPath) {
  const packageDir = path.join(projectRoot, lockPath);

  if (!fs.existsSync(packageDir)) {
    return [];
  }

  return fs
    .readdirSync(packageDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((fileName) =>
      /^(license|licence|copying|copyright|notice)(\..*)?$/iu.test(fileName)
    )
    .sort((left, right) => {
      const weight = (fileName) =>
        fileName.toLowerCase().startsWith("license") ||
        fileName.toLowerCase().startsWith("licence")
          ? 0
          : 1;
      return weight(left) - weight(right) || left.localeCompare(right);
    })
    .map((fileName) => ({
      fileName,
      text: fs.readFileSync(path.join(packageDir, fileName), "utf8").trim()
    }))
    .filter((noticeFile) => noticeFile.text.length > 0);
}

function shouldIncludePackage(lockPath, lockEntry, packageName) {
  if (!lockPath.startsWith("node_modules/") || !packageName) {
    return false;
  }

  return lockEntry.dev !== true || additionalDistributedPackages.has(packageName);
}

const thirdPartyPackages = Object.entries(packages)
  .filter(([lockPath]) => lockPath.length > 0)
  .map(([lockPath, lockEntry]) => {
    const packageName = packageNameFromLockPath(lockPath);
    return { lockEntry, lockPath, packageName };
  })
  .filter(({ lockEntry, lockPath, packageName }) =>
    shouldIncludePackage(lockPath, lockEntry, packageName)
  )
  .filter(({ lockPath }) => hasInstalledPackage(lockPath))
  .map(({ lockEntry, lockPath, packageName }) => {
    const packageJson = readPackageJson(lockPath);
    const name = packageJson?.name ?? packageName;
    const version = packageJson?.version ?? lockEntry.version ?? "unknown";
    const license = normalizeLicense(packageJson?.license ?? lockEntry.license);
    const noticeFiles = findNoticeFiles(lockPath);

    return {
      id: `${name}@${version}`,
      license,
      lockPath,
      name,
      noticeFiles,
      version
    };
  })
  .sort((left, right) => {
    const byName = left.name.localeCompare(right.name);
    return byName || left.version.localeCompare(right.version) || left.lockPath.localeCompare(right.lockPath);
  });

const licenseCounts = new Map();
for (const thirdPartyPackage of thirdPartyPackages) {
  licenseCounts.set(
    thirdPartyPackage.license,
    (licenseCounts.get(thirdPartyPackage.license) ?? 0) + 1
  );
}

const lines = [];
lines.push("THIRD-PARTY NOTICES");
lines.push("===================");
lines.push("");
lines.push("This file lists third-party npm packages used by IntegralNotes runtime dependencies.");
lines.push("Development-only packages are omitted except Electron, whose runtime is distributed with the app.");
lines.push("");
lines.push("License summary");
lines.push("---------------");
for (const [license, count] of [...licenseCounts.entries()].sort((left, right) => {
  return right[1] - left[1] || left[0].localeCompare(right[0]);
})) {
  lines.push(`${count} ${license}`);
}
lines.push("");
lines.push("Package index");
lines.push("-------------");
for (const thirdPartyPackage of thirdPartyPackages) {
  lines.push(
    `- ${thirdPartyPackage.id} (${thirdPartyPackage.license}) - ${thirdPartyPackage.lockPath}`
  );
}
lines.push("");
lines.push("Notices");
lines.push("-------");

for (const thirdPartyPackage of thirdPartyPackages) {
  lines.push("");
  lines.push("--------------------------------------------------------------------------------");
  lines.push(thirdPartyPackage.id);
  lines.push(`License: ${thirdPartyPackage.license}`);
  lines.push(`Package path: ${thirdPartyPackage.lockPath}`);
  lines.push("");

  if (thirdPartyPackage.noticeFiles.length === 0) {
    lines.push("No LICENSE/NOTICE file was found in the installed package.");
    continue;
  }

  for (const noticeFile of thirdPartyPackage.noticeFiles) {
    lines.push(`[${noticeFile.fileName}]`);
    lines.push(noticeFile.text);
    lines.push("");
  }
}

const output = `${lines.join("\n").replace(/\r\n/gu, "\n")}\n`;

fs.mkdirSync(path.dirname(publicNoticesPath), { recursive: true });
fs.mkdirSync(path.dirname(rendererNoticesPath), { recursive: true });
fs.writeFileSync(publicNoticesPath, output, "utf8");
fs.writeFileSync(rendererNoticesPath, output, "utf8");

console.log(`Generated ${thirdPartyPackages.length} package notices.`);
console.log(publicNoticesPath);
console.log(rendererNoticesPath);
