// Runs site/install against release folders on this disk. HOME, PATH and the temporary folder are private to each test and
// nothing reaches the network. The files are placed by the tools of this system, so macOS and Linux each test
// their own branch. Run it with: node --test packaging/tests/*.test.mjs
import assert from "node:assert/strict"
import {execFileSync, spawnSync} from "node:child_process"
import {createHash} from "node:crypto"
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"

const SCRIPT = readFileSync(new URL("../../site/install",import.meta.url),"utf8")
const RELEASES = "https://github.com/JayceBordelon/heldout/releases"
const ASSET = `heldout-${process.platform}-${process.arch}.tar.gz`
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"
const which = tool => execFileSync("/bin/sh",["-c","command -v "+tool],{encoding:"utf8",env:{PATH:SYSTEM_PATH}}).trim()

// A computer of its own: tools that come first on the PATH, a home and a release folder.
function computer(t) {
  const root = mkdtempSync(join(tmpdir(),"heldout-install-"))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const at = (...parts) => join(root,...parts)
  for (const dir of ["tools","home","tmp","release"]) mkdirSync(at(dir))
  const tool = (name,body,dir = "tools") => {
    mkdirSync(at(dir),{recursive:true})
    writeFileSync(at(dir,name),"#!/bin/sh\n"+body+"\n",{mode:0o755})
  }
  // LATEST is where GitHub sends a request for the latest release. Only files are ever downloaded.
  tool("curl",`case "$*" in
    */releases/latest) [ -n "$LATEST" ] && printf %s "$LATEST" ;;
    *file://*) exec ${which("curl")} "$@" ;;
    *) exit 22 ;;
  esac`)
  // On macOS mktemp does not follow TMPDIR.
  tool("mktemp",`exec ${which("mktemp")} "$@" "$HOME/../tmp/XXXXXX"`)
  return {
    at, tool,
    bin: at("home/.local/bin"),
    // The archive has the layout of scripts/package. The program in it prints its version.
    release(version,{file = "bin/heldout", mode = 0o755} = {}) {
      rmSync(at("package"),{recursive:true,force:true})
      mkdirSync(at("package/bin"),{recursive:true})
      writeFileSync(at("package",file),`#!/bin/sh\necho ${version}\n`,{mode})
      execFileSync("tar",["-czf",at("release",ASSET),"-C",at("package"),file],{env:{...process.env,COPYFILE_DISABLE:"1"}})
      const sum = createHash("sha256").update(readFileSync(at("release",ASSET))).digest("hex")
      writeFileSync(at("release/SHA256SUMS"),`${"0".repeat(64)}  Heldout-Desktop-x64.dmg\n${sum}  ${ASSET}\n`)
    },
    // The script arrives on stdin, as from curl | sh.
    install(version,{path = [], ...env} = {}) {
      const {status,stdout,stderr} = spawnSync("/bin/sh",[],{input:SCRIPT,encoding:"utf8",env:{
        PATH:[at("tools"),...path,SYSTEM_PATH].join(":"),HOME:at("home"),SHELL:"/bin/zsh",
        HELDOUT_VERSION:version,HELDOUT_DOWNLOAD_URL:"file://"+at("release"),...env}})
      return {status,output:stdout+stderr}
    },
    // Installs a version whose program then says "old", so that no other copy passes for it.
    installOld(version) {
      this.release(version)
      this.install(version)
      writeFileSync(at("home/.heldout/versions",version,"bin/heldout"),"#!/bin/sh\necho old\n")
    },
    // What a new terminal answers to heldout.
    heldout: () => spawnSync(at("home/.local/bin/heldout"),{encoding:"utf8"}).stdout?.trim(),
    versions: () => readdirSync(at("home/.heldout/versions")).sort(),
  }
}

test("the script picks the program for the computer, or says why there is none",t => {
  const mac = computer(t)
  mac.tool("uname",'[ "$1" = -s ] && echo "$SYSTEM" || echo "$MACHINE"')
  mac.tool("sysctl",'[ "$2" = sysctl.proc_translated ] && [ -n "$TRANSLATED" ] && echo "$TRANSLATED" || exit 1')
  mac.tool("ldd",'echo "$LIBC" >&2')
  const download = name => `could not download ${RELEASES}/download/v9.9.9/heldout-${name}.tar.gz`
  // What uname, sysctl.proc_translated and ldd answer. An Intel Mac does not know that sysctl name.
  for (const [name,SYSTEM,MACHINE,TRANSLATED,LIBC,answer] of [
    ["Apple silicon","Darwin","arm64","0","",download("darwin-arm64")],
    ["Rosetta terminal","Darwin","x86_64","1","",download("darwin-arm64")],
    ["Intel Mac","Darwin","x86_64","","",download("darwin-x64")],
    ["Linux arm64","Linux","aarch64","","ldd (GNU libc) 2.41",download("linux-arm64")],
    ["Linux x64","Linux","x86_64","","ldd (GNU libc) 2.41",download("linux-x64")],
    ["Alpine","Linux","x86_64","","musl libc (x86_64)","musl libc"],
    ["another system","FreeBSD","x86_64","","","FreeBSD is not supported"],
    ["another processor","Linux","riscv64","","","riscv64 is not supported"],
  ]) {
    // Without a download folder the script asks GitHub, where the curl of this test finds nothing.
    const {status,output} = mac.install("9.9.9",{HELDOUT_DOWNLOAD_URL:"",SYSTEM,MACHINE,TRANSLATED,LIBC})
    assert.equal(status,1,name)
    assert(output.includes("heldout install: "+answer),`${name}: expected "${answer}", got "${output}"`)
  }
})

test("the script installs the release that was asked for, or the latest one",t => {
  const mac = computer(t)
  for (const [name,HELDOUT_VERSION,LATEST,answer] of [
    ["the latest","",RELEASES+"/tag/v3.2.1","Downloading heldout 3.2.1 "],
    ["a version","1.0.1",RELEASES+"/tag/v3.2.1","Downloading heldout 1.0.1 "],
    ["a tag","v1.0.1","","Downloading heldout 1.0.1 "],
    ["no release yet","",RELEASES,"could not find a Heldout release"],
    ["no network","","","could not reach GitHub"],
  ]) {
    const {output} = mac.install(HELDOUT_VERSION,{LATEST})
    assert(output.includes(answer),`${name}: expected "${answer}", got "${output}"`)
  }
})

test("a missing tool is named",t => {
  const mac = computer(t)
  const {status,output} = mac.install("1.0.0",{PATH:mac.at("home")})
  assert.deepEqual([status,output],[1,"heldout install: curl is required.\n"])
})

test("a good release ends as a heldout command in ~/.local/bin",t => {
  const mac = computer(t)
  mac.release("1.0.0")
  const {status,output} = mac.install("1.0.0")
  assert.equal(status,0,output)
  assert.equal(mac.heldout(),"1.0.0")
  assert.equal(readlinkSync(mac.at("home/.heldout/current")),"versions/1.0.0")
  assert.deepEqual(readdirSync(mac.at("tmp")),[],"the download is removed")
})

test("heldout works after every step of an update and of installing the same version again",t => {
  const mac = computer(t)
  mac.release("1.0.0")
  mac.install("1.0.0")
  // An update that was cut off left this behind.
  mkdirSync(mac.at("home/.heldout/versions/2.0.0.new/bin"),{recursive:true})
  writeFileSync(mac.at("home/.heldout/versions/2.0.0.new/old"),"")
  // On macOS ln removes a link before it makes the new one, so it must not touch a link that works.
  mac.tool("ln",`for last; do :; done
    [ ! -x "$last" ] || echo "ln $*" >> "$HOME/gone"
    exec ${which("ln")} "$@"`)
  for (const name of ["rm","mv"]) {
    mac.tool(name,`${which(name)} "$@" || exit
      [ -x "$HOME/.local/bin/heldout" ] || echo "${name} $*" >> "$HOME/gone"`)
  }
  mac.release("2.0.0")
  for (const name of ["an update","the same version again"]) {
    const {status,output} = mac.install("2.0.0")
    assert.equal(status,0,name+": "+output)
    assert.equal(mac.heldout(),"2.0.0",name)
    assert.equal(existsSync(mac.at("home/gone")) ? readFileSync(mac.at("home/gone"),"utf8") : "","",name+": heldout was missing after")
    assert.deepEqual(mac.versions(),["1.0.0","2.0.0"],name)
  }
  assert.deepEqual(readdirSync(mac.at("home/.heldout/versions/2.0.0")),["bin"])
  assert.deepEqual(readdirSync(mac.at("home/.heldout")).sort(),["current","versions"])
})

test("the script leaves the heldout of a Linux app alone, and either one can be updated",t => {
  const linux = computer(t)
  // The archive of the app, unpacked with the command from docs/index.md.
  const unpack = version => {
    for (const name of ["heldout","heldout-desktop"]) linux.tool(name,"echo app "+version,"app/bin")
    execFileSync("tar",["-czf",linux.at("app.tar.gz"),"-C",linux.at("app"),"bin"],{env:{...process.env,COPYFILE_DISABLE:"1"}})
    mkdirSync(linux.at("home/.local"),{recursive:true})
    execFileSync("tar",["-xzf",linux.at("app.tar.gz"),"-C",linux.at("home/.local")])
  }
  // The app starts only a regular file beside it.
  const works = version => {
    assert(lstatSync(join(linux.bin,"heldout")).isFile(),"heldout is not the app's own file")
    assert.equal(linux.heldout(),"app "+version)
  }
  linux.release("1.0.0")
  linux.install("1.0.0")
  unpack("1.0.0")
  works("1.0.0")
  linux.release("2.0.0")
  const {status,output} = linux.install("2.0.0")
  assert.equal(status,1,output)
  assert(output.includes("already brings heldout"),output)
  works("1.0.0")
  assert.deepEqual(linux.versions(),["1.0.0"])
  unpack("2.0.0")
  works("2.0.0")
})

test("installing the same version again repairs it",t => {
  const mac = computer(t)
  mac.release("1.0.0")
  mac.install("1.0.0")
  writeFileSync(mac.at("home/.heldout/versions/1.0.0/bin/heldout"),"broken")
  const {status,output} = mac.install("1.0.0")
  assert.equal(status,0,output)
  assert.equal(mac.heldout(),"1.0.0")
  assert.deepEqual(mac.versions(),["1.0.0"])
})

test("a release that cannot be trusted or used leaves the installed version alone",t => {
  const mac = computer(t)
  mac.installOld("1.0.0")
  const sums = mac.at("release/SHA256SUMS")
  for (const [name,version,options,spoil,answer] of [
    ["a wrong checksum","2.0.0",{},() => writeFileSync(sums,`${"0".repeat(64)}  ${ASSET}\n`),"does not match SHA256SUMS"],
    ["no checksum for this archive","2.0.0",{},() => writeFileSync(sums,`${"0".repeat(64)}  Heldout-Desktop-x64.dmg\n`),"does not match SHA256SUMS"],
    ["no SHA256SUMS","2.0.0",{},() => rmSync(sums),"could not download file://"+sums],
    ["an archive without bin/heldout","2.0.0",{file:"heldout"},() => {},"holds no bin/heldout"],
    ["an archive without bin/heldout, of the installed version","1.0.0",{file:"heldout"},() => {},"holds no bin/heldout"],
    ["a program that cannot run","2.0.0",{mode:0o644},() => {},"holds no bin/heldout"],
  ]) {
    mac.release(version,options)
    spoil()
    const {status,output} = mac.install(version)
    assert.equal(status,1,name+": "+output)
    assert(output.includes(answer),`${name}: expected "${answer}", got "${output}"`)
    assert.equal(mac.heldout(),"old",name)
    assert.deepEqual(mac.versions(),["1.0.0"],name)
    assert.deepEqual(readdirSync(mac.at("tmp")),[],name+" left its download")
  }
})

test("a stopped script leaves a whole heldout and no part of another one",t => {
  const mac = computer(t)
  mac.installOld("1.0.0")
  mac.release("1.0.0")
  // The tool does its work, then the signal reaches the script. dash runs no EXIT trap for a signal alone.
  for (const [name,tool,signal,status,heldout] of [
    ["Ctrl+C while unpacking","tar","INT",130,"old"],
    ["a closed terminal while unpacking","tar","HUP",129,"old"],
    ["a kill while unpacking","tar","TERM",143,"old"],
    ["Ctrl+C after the new program took its place","mv","INT",130,"1.0.0"],
  ]) {
    mac.tool(tool,`${which(tool)} "$@" && kill -${signal} $PPID`)
    const run = mac.install("1.0.0")
    rmSync(mac.at("tools",tool))
    assert.equal(run.status,status,name+": "+run.output)
    assert.equal(mac.heldout(),heldout,name)
    assert.deepEqual(mac.versions(),["1.0.0"],name)
    assert.deepEqual(readdirSync(mac.at("tmp")),[],name+" left its download")
  }
})

test("the installed version stays when the new one cannot take its place",t => {
  const mac = computer(t)
  mac.installOld("1.0.0")
  mac.release("1.0.0")
  mac.tool("mv",`case "$*" in */versions/*.new*) exit 1 ;; esac
    exec ${which("mv")} "$@"`)
  const {status,output} = mac.install("1.0.0")
  assert.equal(status,1,output)
  assert.equal(mac.heldout(),"old")
  assert.deepEqual(mac.versions(),["1.0.0"])
})

test("the last lines say what keeps heldout from starting in a terminal",t => {
  const mac = computer(t)
  mac.release("1.0.0")
  mac.tool("heldout","echo another","other")
  const other = mac.at("other"), missing = "is not on your PATH"
  const bash = process.platform === "darwin" ? "~/.bash_profile" : "~/.bashrc"
  for (const [name,path,SHELL,holds,lacks] of [
    ["heldout is found",[mac.bin,other],"/bin/zsh","Run heldout to start","your PATH"],
    ["another heldout comes first",[other,mac.bin],"/bin/zsh","first on your PATH: "+other+"/heldout",missing],
    ["zsh",[],"/bin/zsh",">> ~/.zshrc",other],
    ["bash",[],"/bin/bash",">> "+bash,other],
    ["fish",[],"/usr/bin/fish","fish_add_path ~/.local/bin",">>"],
    ["no known shell",[],"",">> ~/.profile",other],
  ]) {
    const {status,output} = mac.install("1.0.0",{path,SHELL})
    assert.equal(status,0,name+": "+output)
    assert(output.includes(holds),`${name}: expected "${holds}", got "${output}"`)
    assert(!output.includes(lacks),`${name}: did not expect "${lacks}", got "${output}"`)
  }
})
