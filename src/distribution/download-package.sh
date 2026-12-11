install_package() (
  local store="$1" digest="$2" package_origin="$3" access_code="${4:-}"
  local release="$store/$digest" main=src/runner/cli.mjs stage
  if [[ -f "$release/$main" ]]; then exit 0; fi
  mkdir -p "$store"
  stage=$(mktemp -d "$store/.unpack.XXXXXXXX")
  trap 'rm -rf "$stage"' EXIT
  printf '%s' "$access_code" | "$runner_node" -e '
const fs = require("node:fs"), crypto = require("node:crypto");
const [origin, digest, destination] = process.argv.slice(1);
async function download() {
  const code = fs.readFileSync(0, "utf8");
  const response = await fetch(origin + "/runner/runner-" + digest + ".zip", {
    headers: code ? {Authorization:"Bearer " + code} : {}, redirect:"error", signal:AbortSignal.timeout(120000)
  });
  if (!response.ok) throw Error("Runner download returned HTTP " + response.status + ". Rerun the installer.");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (crypto.createHash("sha256").update(bytes).digest("hex") !== digest) throw Error("Runner package checksum mismatch.");
  fs.writeFileSync(destination, bytes, {mode:0o600});
}
download().catch(error => { console.error(error.message); process.exitCode = 1; });
' "$package_origin" "$digest" "$stage/runner.zip"
  mkdir "$stage/files"
  unzip -qo "$stage/runner.zip" -d "$stage/files"
  [[ -f "$stage/files/$main" ]] || { echo 'Runner package is missing its CLI entry point.' >&2; exit 1; }
  "$runner_node" -e 'const fs=require("node:fs");try{fs.renameSync(process.argv[1],process.argv[2])}catch(e){if(!["ENOTEMPTY","EEXIST"].includes(e.code))throw e}' "$stage/files" "$release"
  [[ -f "$release/$main" ]] || { echo 'Unable to publish the runner installation.' >&2; exit 1; }
)
