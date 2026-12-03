import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

test("project-token setup writes only the agent credential and never forwards the project input to subprocesses", async t => {
    if (process.platform !== "linux" || process.arch !== "x64") {
        t.skip("Linux/x64-only behavior: the main step exits early on unsupported platforms")
        return
    }

    const directory = await mkdtemp(join(tmpdir(), "garnet-project-token-"))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const projectToken = "fixture-project-token"

    for (const scenario of ["registered", "reflected-error", "reflected-credential", "reflected-policy"]) {
        const statePath = join(directory, `${scenario}.state`)
        await writeFile(statePath, "")
        const output = execFileSync(
            process.execPath,
            [
                "--experimental-test-module-mocks",
                "--disable-warning=ExperimentalWarning",
                "--input-type=module",
                "--eval",
                `
                import assert from "node:assert/strict"
                import { readFile } from "node:fs/promises"
                import { Readable } from "node:stream"
                import { mock } from "node:test"

                const scenario = ${JSON.stringify(scenario)}
                const projectToken = ${JSON.stringify(projectToken)}
                const agentToken = "fixture-agent-token"
                let installed = ""
                const subprocesses = []
                const requests = []
                const setTimeout = globalThis.setTimeout
                globalThis.setTimeout = (fn, ms, ...args) => setTimeout(fn, ms === 5000 ? 0 : ms, ...args)

                mock.module("@actions/http-client", { exports: {
                    HttpClient: class {
                        async get() {
                            const message = Readable.from([Buffer.from("fixture sensor asset")])
                            message.statusCode = 200
                            return { message }
                        }
                    },
                } })
                mock.module("@actions/exec", { exports: {
                    exec: async (command, args, options) => {
                        subprocesses.push({ command, args, env: { ...process.env, ...options?.env } })
                        if (args.at(-1) === "/etc/default/jibril") {
                            installed = await readFile(args.at(-2), "utf8")
                        }
                        if (args.includes("is-active")) options.listeners.stdout(Buffer.from("active"))
                        return 0
                    },
                    getExecOutput: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
                } })
                globalThis.fetch = async (url, options) => {
                    requests.push([url.pathname, options.headers])
                    if (url.pathname === "/api/v1/agents") {
                        if (scenario === "reflected-error") {
                            return Response.json({ error: "rejected " + projectToken }, { status: 403 })
                        }
                        return Response.json({ id: "fixture-agent", agent_token:
                            scenario === "reflected-credential" ? projectToken : agentToken,
                        })
                    }
                    return new Response(scenario === "reflected-policy" ? projectToken : "rules: []")
                }

                await import("./src/main.js")
                process.on("beforeExit", () => {
                    assert.equal(requests[0]?.[0], "/api/v1/agents")
                    for (const [endpoint, headers] of requests) {
                        if (endpoint === "/api/v1/agent/stopped") {
                            assert.equal(headers["X-Agent-Token"], agentToken)
                            assert.equal(headers["X-Project-Token"], undefined)
                        } else {
                            assert.equal(headers["X-Project-Token"], projectToken)
                        }
                    }
                    assert.ok(subprocesses.length > 0)
                    assert.ok(subprocesses.every(({ args, env }) =>
                        !("INPUT_API_TOKEN" in env) && !("GARNET_API_TOKEN" in env) &&
                        !args.some(arg => arg.includes(projectToken))
                    ))
                    if (scenario === "registered") {
                        assert.ok(installed.includes("GARNET_AGENT_TOKEN=" + agentToken + "\\n"))
                        assert.ok(!installed.includes(projectToken) && !installed.includes("GARNET_API_TOKEN="))
                    } else {
                        assert.equal(installed, "")
                    }
                })
                `,
            ],
            {
                cwd: new URL("../", import.meta.url),
                encoding: "utf8",
                env: {
                    PATH: process.env.PATH,
                    INPUT_API_TOKEN: projectToken,
                    GARNET_API_TOKEN: projectToken,
                    INPUT_API_URL: "https://api.garnet.ai",
                    INPUT_JIBRIL_VERSION: "v2.16.0",
                    GITHUB_STATE: statePath,
                    GITHUB_REPOSITORY: "fixture/repo",
                    GITHUB_REPOSITORY_ID: "123",
                    GITHUB_RUN_ID: "456",
                    GITHUB_WORKFLOW: "CI",
                    GITHUB_JOB: "test",
                },
            },
        )
        const state = await readFile(statePath, "utf8")
        assert.ok(!state.includes(projectToken))
        assert.ok(!output.split("\n").filter(line => !line.startsWith("::add-mask::")).join("\n").includes(projectToken))
        if (scenario === "registered") {
            assert.match(state, /jibrilStarted/)
        } else {
            assert.doesNotMatch(state, /jibrilStarted/)
            assert.match(output, /Jibril did not start/)
        }
    }
})

test("post step writes terminal summaries and resolves a recorded profile with its own project input", async t => {
    if (process.platform !== "linux" || process.arch !== "x64") {
        t.skip("Linux/x64-only behavior: the post step exits early on unsupported platforms")
        return
    }

    const directory = await mkdtemp(join(tmpdir(), "garnet-terminal-"))
    t.after(() => rm(directory, { recursive: true, force: true }))
    for (const state of ["missing", "empty", "invalid", "present"]) {
        const summaryPath = join(directory, `${state}.md`)
        const output = execFileSync(
            process.execPath,
            [
                "--experimental-test-module-mocks",
                "--disable-warning=ExperimentalWarning",
                "--input-type=module",
                "--eval",
                `
                import assert from "node:assert/strict"
                import { mock } from "node:test"
                const state = ${JSON.stringify(state)}
                const profile = JSON.stringify({ github: { repository: "fixture/repo", job: "test", run_id: "456" } })
                const requests = []
                const subprocessEnvs = []
                let now = 0
                Date.now = () => { now += 100000; return now }
                mock.module("@actions/exec", { exports: {
                    exec: async () => {
                        subprocessEnvs.push({ ...process.env })
                        return 0
                    },
                    getExecOutput: async (command, args) => {
                        subprocessEnvs.push({ ...process.env })
                        if (args[0] === "stat") return {
                            exitCode: state === "missing" ? 1 : 0,
                            stdout: state === "present" ? String(profile.length) : state === "invalid" ? "8" : "0",
                            stderr: "",
                        }
                        if (args[0] === "cat") return {
                            exitCode: 0, stdout: state === "present" ? profile : state === "invalid" ? "not json" : "",
                            stderr: "",
                        }
                        return { exitCode: 0, stdout: "ActiveState=inactive\\nResult=success\\nExecMainStatus=0", stderr: "" }
                    },
                } })
                globalThis.fetch = async (url, options) => {
                    requests.push([url.pathname, options.headers["X-Project-Token"]])
                    return Response.json({ items: [{ id: "fixture-envelope", runID: "456" }] })
                }
                await import("./src/post.js")
                process.on("beforeExit", () => {
                    assert.ok(subprocessEnvs.length > 0)
                    assert.ok(subprocessEnvs.every(env => !("INPUT_API_TOKEN" in env) && !("GARNET_API_TOKEN" in env)))
                    assert.deepEqual(requests, state === "present"
                        ? [["/api/v1/agents/fixture-agent/profiles", "fixture-project-token"]]
                        : [])
                })
            `,
            ],
            {
                cwd: new URL("../", import.meta.url),
                encoding: "utf8",
                env: {
                    PATH: process.env.PATH,
                    INPUT_API_TOKEN: "fixture-project-token",
                    GARNET_API_TOKEN: "unused-legacy-env-token",
                    GITHUB_STEP_SUMMARY: summaryPath,
                    GITHUB_RUN_ID: "456",
                    STATE_agentID: "fixture-agent",
                    STATE_jibrilStarted: "true",
                    STATE_stopTimeoutSeconds: "30",
                    GARNET_POST_PROFILE_WAIT_SECONDS: "1",
                },
            },
        )
        assert.doesNotMatch(output, /::error::|failed to write Runtime Review summary/)
        const summary = await readFile(summaryPath, "utf8")
        if (state === "present") {
            assert.match(summary, /profile=fixture-envelope/)
            continue
        }
        assert.match(summary, /### Runtime behavior not recorded/)
        assert.match(summary, /job ended without a usable record of its runtime behavior/)
        assert.doesNotMatch(summary, /still being recorded|pending|View this job/)
    }
})

test("setup failure is fail-open with a redacted terminal summary", async t => {
    const directory = await mkdtemp(join(tmpdir(), "garnet-start-failure-"))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const summaryPath = join(directory, "summary.md")
    const secret = "fixture-sensitive-value"
    const output = execFileSync(
        process.execPath,
        [
            "--experimental-test-module-mocks",
            "--disable-warning=ExperimentalWarning",
            "--input-type=module",
            "--eval",
            `
            import assert from "node:assert/strict"
            import { mock } from "node:test"
            mock.module("@actions/exec", { namedExports: {
                exec: async () => { throw new Error("no root execution expected") },
                getExecOutput: async () => ({
                    exitCode: 0, stdout: "diagnostic fixture-sensitive-value", stderr: "",
                }),
            } })
            const { run } = await import("./src/action.js")
            assert.equal(await run("fixture-sensitive-value"), false)
        `,
        ],
        {
            cwd: new URL("../", import.meta.url),
            encoding: "utf8",
            env: {
                PATH: process.env.PATH,
                GARNET_API_URL: "http://api.garnet.ai",
                GITHUB_STEP_SUMMARY: summaryPath,
            },
        },
    )
    const summary = await readFile(summaryPath, "utf8")
    assert.match(output, /::warning::Jibril did not start/)
    assert.match(summary, /### Runtime behavior not recorded/)
    assert.match(summary, /sensor did not start on this runner/)
    assert.match(summary, /sensor startup log/)
    assert.ok(!output.includes(secret))
    assert.ok(!summary.includes(secret))
})
