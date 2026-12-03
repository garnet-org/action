// This script installs jibril, calls the control-plane API to create the
// agent and fetch network policy, and sets up Jibril as a systemd service.

import * as core from "@actions/core"
import * as exec from "@actions/exec"
import { HttpClient } from "@actions/http-client"
import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { pipeline } from "node:stream/promises"
import { createGitHubContext, getProfileJobName, getProfileSha, getWorkflowFilePath } from "./github-context.js"

import { resolveCredentialMode } from "./credential-less-run.js"
import { appendUnrecordedSummary } from "./job-summary.js"
import { ControlPlaneClient } from "./control-plane/client.js"
import { getEnv, getErrorMessage, isSupportedArch, isSupportedPlatform, pathExists, waitForDelay } from "./shared.js"
import { getGitHubIDToken, isMissingOIDCPermissionError, resolveOIDCAudience } from "./oidc.js"
import { readJibrilUnitState } from "./jibril-unit-state.js"
import {
    buildStartFailedRequest,
    formatStartFailureDetail,
    renderStartFailureSummary,
    START_FAILURE_EXCERPT_MAX_CHARS,
    START_FAILURE_REASON_MAX_CHARS,
    truncateHead,
    truncateTail,
} from "./start-failure.js"
import { versionAtLeast } from "./jibril-version.js"
import {
    JIBRIL_EBPF_STATUS_FILE,
    formatAttachFailures,
    formatEbpfErrors,
    formatJibrilStatusSummary,
    formatKernelGaps,
    parseJibrilStatus,
} from "./jibril-status.js"
import { redactString } from "./redact.js"

/**
 * @typedef {import("./jibril-status.js").JibrilStatus} JibrilStatus
 */

/**
 * @typedef {import("@actions/exec").ExecOptions} ExecOptions
 */

/**
 * @typedef {{ stdout: string, stderr: string }} ExecCaptureResult
 */

const INSTPATH = "/usr/local/bin"
// Default Jibril sensor version: the same stable pin as the floating v2 tag,
// so the sensor never floats under an unchanged action ref.
export const JIBRIL_STABLE_VERSION = "v2.18.0"
// From v2.17.0 on a release ships one linux-x86_64 tarball carrying the binary
// next to its checksums, a release manifest, and a detached Sigstore bundle for
// each of those payloads. Older releases only offer the bare `jibril` asset.
const JIBRIL_RELEASES_REPO = "garnet-org/jibril-releases"
const JIBRIL_RELEASES_URL = `https://github.com/${JIBRIL_RELEASES_REPO}/releases`
// The release workflow signs its own attestation over the bundle payloads.
// `gh attestation verify` filters on SLSA provenance by default, which this
// release process does not publish, so the predicate type is passed explicitly.
// Update both if the jibril release workflow ever changes them.
const JIBRIL_ATTESTATION_PREDICATE = `https://github.com/${JIBRIL_RELEASES_REPO}/attestations/release/v1`
const JIBRIL_SIGNER_WORKFLOW = `${JIBRIL_RELEASES_REPO}/.github/workflows/jibril-public-release.yml`
const JIBRIL_BINARY = "jibril"
const JIBRIL_CHECKSUMS = "jibril-checksums.txt"
const JIBRIL_MANIFEST = "release.json"
const SIGSTORE_SUFFIX = ".sigstore.json"
// Stop ceiling for the jibril unit. On stop the daemon flushes its whole
// event backlog and writes the JSON profile only when the flush completes;
// the binary's stock TimeoutStopSec=600 has been observed SIGKILLing the
// flush mid-way on ~60-minute jobs, losing the profile. The drop-in raises
// the ceiling so heavy flushes complete; the post step reads the effective
// value live and bounds its own wait to it.
const JIBRIL_STOP_TIMEOUT_ENV = "GARNET_JIBRIL_STOP_TIMEOUT_SECONDS"
const DEFAULT_JIBRIL_STOP_TIMEOUT_SECONDS = 1800
// `systemctl start` returns once the unit is activating, not once the sensor
// is attached, so the job's first steps could run before any event was
// captured. From v2.17.0 on jibril writes its eBPF readiness file immediately
// before entering the event loop, which turns that gap into something the
// action can wait on instead of guess at.
const JIBRIL_READY_TIMEOUT_SECONDS = 30
// The poll interval, not the clock, is what bounds how precisely readiness
// can be timed, so it is kept short enough for the reported figure to mean
// something. Each tick costs two cheap root reads.
const JIBRIL_READY_POLL_INTERVAL_MS = 200
// Undocumented, for CI only: takes a run that could authenticate down the
// relay path instead, so the branch fork pull requests depend on can be
// exercised from a branch that has credentials.
const FORCE_RELAY_ENV = "GARNET_ACTION_FORCE_RUN_ARTIFACT"

/**
 * @param {string} projectToken
 * @returns {Promise<boolean>} Whether Jibril started successfully.
 */
export async function run(projectToken) {
    let tmpDir = ""
    /** @type {StartContext} */
    const startContext = { apiURL: "", agentToken: "" }
    try {
        // Get the variables from the environment.
        const TOKEN = projectToken.trim()
        const API = validateApiURL(getEnv("GARNET_API_URL", "https://api.garnet.ai"))
        startContext.apiURL = API
        let JIBRILVER = resolveJibrilVersion(getEnv("JIBRIL_VERSION", ""), getEnv("GITHUB_ACTION_REF", ""))
        const DEBUG = getEnv("DEBUG", "false")

        // Relay mode records the job locally and hands the run to the Garnet
        // GitHub App through a workflow artifact, because no credential can
        // reach the control plane from here.
        let relayMode = getEnv(FORCE_RELAY_ENV, "false") === "true"
        if (relayMode) {
            core.warning(
                `${FORCE_RELAY_ENV} is set: this run is recorded through the workflow artifact relay and is not ` +
                    "registered with the control plane, exactly as a fork pull request would be.",
            )
        } else if (TOKEN === "") {
            const credentialMode = await resolveCredentialMode({
                eventName: getEnv("GITHUB_EVENT_NAME"),
                eventPath: getEnv("GITHUB_EVENT_PATH"),
                repository: getEnv("GITHUB_REPOSITORY"),
            })
            // A warning, not an info line: the skip has to be visible as a run
            // annotation, otherwise a credential-less run reads as a silent no-op.
            if (credentialMode.mode === "skip") {
                core.warning(credentialMode.reason)
                await appendUnrecordedSummary(credentialMode.reason)
                return false
            }

            relayMode = credentialMode.mode === "relay"
            if (relayMode) {
                core.info(credentialMode.reason)
            }
        }

        /** @type {ControlPlaneAuth} */
        let controlPlaneAuth = { projectToken: "", workflowToken: "", workflowTokenExpiresAt: "" }
        if (!relayMode) {
            controlPlaneAuth = await resolveControlPlaneAuth({
                apiURL: API,
                apiToken: TOKEN,
            })
        }

        // Prevent accidental leakage of tokens in logs.
        if (controlPlaneAuth.workflowToken !== "") {
            core.setSecret(controlPlaneAuth.workflowToken)
        }
        const GITHUB_TOKEN = getEnv("GITHUB_TOKEN", "")
        if (GITHUB_TOKEN !== "") {
            core.setSecret(GITHUB_TOKEN)
        }
        const AI_TOKEN = getEnv("AI_TOKEN", "")
        if (AI_TOKEN !== "") {
            core.setSecret(AI_TOKEN)
        }

        const workspace = getEnv("GITHUB_WORKSPACE")
        if (!workspace) {
            core.warning("GITHUB_WORKSPACE is not set. Jibril workflow-file resolution may be limited.")
        } else if (!(await pathExists(path.join(workspace, ".git")))) {
            core.warning(
                "No repository checkout found. Jibril will rely on the GitHub API to fetch the running workflow file; " +
                    "if that fails, add 'actions/checkout@v6' before this action as a fallback.",
            )
        }

        const platform = os.platform()
        if (!isSupportedPlatform(platform)) {
            core.warning(`Garnet runtime monitoring requires Linux (eBPF-based). Skipping on ${platform}.`)
            return false
        }

        const arch = os.arch()
        if (!isSupportedArch(arch)) {
            core.warning(
                `Garnet runtime monitoring requires x86_64 (jibril is only available for amd64). Skipping on ${arch}.`,
            )
            return false
        }

        if (JIBRILVER !== "latest" && !JIBRILVER.startsWith("v")) {
            JIBRILVER = `v${JIBRILVER}`
        }
        validateJibrilVersion(JIBRILVER)

        // The bundled tarball's filename embeds the tag, and the agent record
        // should name the exact sensor that ran.
        if (JIBRILVER === "latest") {
            JIBRILVER = await resolveLatestJibrilTag()
        }

        core.info(`API server: ${API}`)
        core.info(`Jibril Version: ${JIBRILVER}`)

        // The post step gates its own version-dependent behavior on the exact
        // sensor that ran, so it gets the resolved tag rather than a set of
        // per-feature booleans decided here.
        core.saveState("jibrilVersion", JIBRILVER)

        // Create a temporary directory for the script to use.
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "garnet-"))

        const jibrilDest = await downloadJibril(JIBRILVER, tmpDir)
        if (!(await pathExists(jibrilDest))) {
            throw new Error("Failed to download jibril binary")
        }
        await execSudo(["mv", jibrilDest, `${INSTPATH}/jibril`])
        await execSudo(["chmod", "+x", `${INSTPATH}/jibril`])

        // Create github context.
        core.info("Creating github context")
        const githubContext = await createGitHubContext()

        // Resolve runtime values for agent creation.
        const VERSION = JIBRILVER
        const RUNNER_IP = getFirstIpv4() || "127.0.0.1"

        let SYSTEM_MACHINE_ID = os.hostname()
        const machineIDPaths = ["/etc/machine-id", "/var/lib/dbus/machine-id"]
        for (const p of machineIDPaths) {
            if (await pathExists(p)) {
                SYSTEM_MACHINE_ID = (await fs.readFile(p, "utf8")).trim()
                break
            }
        }

        const MACHINE_ID = SYSTEM_MACHINE_ID
        const profileJob = getProfileJobName()
        const HOSTNAME = `${os.hostname()}-${getEnv("GITHUB_RUN_ID")}-${profileJob}`
        const AGENT_OS = normalizeAgentOs(os.platform())
        const AGENT_ARCH = normalizeAgentArch(os.arch())

        // Internal test toggle: when true, we ask the control-plane to skip posting
        // the profile GitHub App comment for this run.
        const skipProfileGitHubComment = getEnv("GARNET_ACTION_SKIP_GITHUB_APP_COMMENT", "false") === "true"

        const controlPlaneClient = new ControlPlaneClient({
            baseURL: API,
            projectToken: controlPlaneAuth.projectToken,
            workflowToken: controlPlaneAuth.workflowToken,
        })

        /** @type {import("./control-plane/types.js").CreateAgentRequest} */
        const createAgentInput = {
            os: AGENT_OS,
            arch: AGENT_ARCH,
            hostname: HOSTNAME,
            version: VERSION,
            ip: RUNNER_IP,
            machine_id: MACHINE_ID,
            kind: "github",
            github_context: githubContext,
        }

        if (skipProfileGitHubComment) {
            createAgentInput.labels = {
                "garnet.ai/skipProfileGitHubComment": "true",
            }
        }

        let AGENT_ID = ""
        let AGENT_TOKEN = ""
        if (relayMode) {
            // The post step relays this exact body rather than rebuilding it
            // from a second set of reads.
            core.saveState("relayAgent", JSON.stringify(createAgentInput))
            core.info("Skipping agent registration: this run is relayed through a workflow artifact")
        } else {
            core.info("Creating github agent")

            try {
                const createdAgent = await controlPlaneClient.createAgent(createAgentInput)
                if (TOKEN !== "" && (createdAgent.id.includes(TOKEN) || createdAgent.agent_token.includes(TOKEN))) {
                    throw new Error("Control plane included the project token in the agent registration response")
                }
                AGENT_ID = createdAgent.id
                AGENT_TOKEN = createdAgent.agent_token
            } catch (error) {
                throw new Error(`Failed to create agent: ${getErrorMessage(error)}`)
            }
        }

        if (AGENT_TOKEN) core.setSecret(AGENT_TOKEN)
        startContext.agentToken = AGENT_TOKEN

        if (AGENT_ID !== "") {
            core.info(`Created agent with ID: ${AGENT_ID}`)
        }
        core.setOutput("agent_id", AGENT_ID)

        // The post step resolves the run's profile envelope ID from this agent.
        core.saveState("agentID", AGENT_ID)

        // The post step authenticates as this agent to report stop reasons.
        core.saveState("agentToken", AGENT_TOKEN)

        // A relay run has no control plane to fetch a managed policy from,
        // and jibril starts fine without one.
        let netpolicyPath = ""
        if (!relayMode) {
            const REPO_ID = getEnv("GITHUB_REPOSITORY")
            const WORKFLOW = getEnv("GITHUB_WORKFLOW")
            netpolicyPath = path.join(tmpDir, "netpolicy.yaml")

            core.info(`Fetching network policy for ${REPO_ID}/${WORKFLOW}...`)
            try {
                const networkPolicyYaml = await controlPlaneClient.mergedNetPoliciesAsYAML({
                    repository_id: REPO_ID,
                    workflow_name: WORKFLOW,
                })

                if (TOKEN !== "" && networkPolicyYaml.includes(TOKEN)) {
                    throw new Error("Control plane included the project token in the network policy")
                }
                validateNetworkPolicyYAML(networkPolicyYaml)
                await fs.writeFile(netpolicyPath, networkPolicyYaml)
            } catch (error) {
                throw new Error(`Failed to fetch network policy: ${getErrorMessage(error)}`)
            }

            if (!(await pathExists(netpolicyPath))) {
                throw new Error("Network policy file was not created")
            }

            core.info(`Network policy saved to ${netpolicyPath}`)
            if (DEBUG === "true") {
                const content = await fs.readFile(netpolicyPath, "utf8")
                core.info(content.split("\n").slice(0, 20).join("\n"))
            }
        }

        // Set the environment variables for Jibril.
        process.env.GARNET_API_URL = API
        process.env.GARNET_AGENT_TOKEN = AGENT_TOKEN
        process.env.GITHUB_WORKFLOW_FILE = getWorkflowFilePath()

        // Create Jibril default environment file
        core.info("Creating Jibril default environment file")

        const garnetCredentialLines = buildGarnetCredentialLines({
            relayMode,
            agentToken: AGENT_TOKEN,
        })

        const jobIndexLine = buildJobIndexLine(getEnv("GITHUB_STRATEGY_JOB_INDEX"))

        const jibrilDefault = `# Garnet API configuration
GARNET_API_URL=${process.env.GARNET_API_URL}
${garnetCredentialLines}GARNET_SAR=${getEnv("GARNET_SAR", "true")}
# AI configuration
AI_ENABLED=${getEnv("AI_ENABLED", "false")}
AI_MODE=${getEnv("AI_MODE", "reason")}
AI_TOKEN=${getEnv("AI_TOKEN")}
AI_MODEL=${getEnv("AI_MODEL", "gpt-4o")}
AI_TEMPERATURE=${getEnv("AI_TEMPERATURE", "0.3")}
# Runner information
RUNNER_ARCH=${getEnv("RUNNER_ARCH")}
RUNNER_OS=${getEnv("RUNNER_OS")}
# Jibril writes profile outputs to these files
JIBRIL_PROFILER_FILE=${getEnv("JIBRIL_PROFILER_FILE")}
JIBRIL_JSONPROFILER_FILE=${getEnv("JIBRIL_JSONPROFILER_FILE")}
# GitHub context
GITHUB_ACTION=${getEnv("GITHUB_ACTION", "__run")}
GITHUB_ACTOR_ID=${getEnv("GITHUB_ACTOR_ID")}
GITHUB_ACTOR=${getEnv("GITHUB_ACTOR")}
GITHUB_EVENT_NAME=${getEnv("GITHUB_EVENT_NAME")}
GITHUB_JOB=${getEnv("GITHUB_JOB")}
GITHUB_REF_NAME=${getEnv("GITHUB_REF_NAME")}
GITHUB_REF_PROTECTED=${getEnv("GITHUB_REF_PROTECTED")}
GITHUB_REF_TYPE=${getEnv("GITHUB_REF_TYPE")}
GITHUB_REF=${getEnv("GITHUB_REF")}
GITHUB_REPOSITORY_ID=${getEnv("GITHUB_REPOSITORY_ID")}
GITHUB_REPOSITORY_OWNER_ID=${getEnv("GITHUB_REPOSITORY_OWNER_ID")}
GITHUB_REPOSITORY_OWNER=${getEnv("GITHUB_REPOSITORY_OWNER")}
GITHUB_REPOSITORY=${getEnv("GITHUB_REPOSITORY")}
GITHUB_API_URL=${getEnv("GITHUB_API_URL")}
GITHUB_RUN_ATTEMPT=${getEnv("GITHUB_RUN_ATTEMPT")}
GITHUB_RUN_ID=${getEnv("GITHUB_RUN_ID")}
GITHUB_RUN_NUMBER=${getEnv("GITHUB_RUN_NUMBER")}
GITHUB_SERVER_URL=${getEnv("GITHUB_SERVER_URL")}
GITHUB_SHA=${getEnv("GITHUB_SHA")}
GITHUB_HEAD_SHA=${await getProfileSha()}
${jobIndexLine}GITHUB_STEP_SUMMARY=${getEnv("GITHUB_STEP_SUMMARY")}
GITHUB_TOKEN=${getEnv("GITHUB_TOKEN")}
GITHUB_TRIGGERING_ACTOR=${getEnv("GITHUB_TRIGGERING_ACTOR")}
GITHUB_WORKFLOW_REF=${getEnv("GITHUB_WORKFLOW_REF")}
GITHUB_WORKFLOW_SHA=${getEnv("GITHUB_WORKFLOW_SHA")}
GITHUB_WORKFLOW=${getEnv("GITHUB_WORKFLOW")}
GITHUB_WORKFLOW_FILE=${getEnv("GITHUB_WORKFLOW_FILE")}
GITHUB_WORKSPACE=${getEnv("GITHUB_WORKSPACE")}
`

        const jibrilDefaultPath = path.join(tmpDir, "jibril.default")
        await fs.writeFile(jibrilDefaultPath, jibrilDefault)

        core.info("Installing default environment file to /etc/default/jibril")
        await execSudo(["install", "-D", "-o", "root", "-m", "600", jibrilDefaultPath, "/etc/default/jibril"])

        // Verify default environment file (redacted for security).
        if (DEBUG === "true") {
            const defaultContent = await readRootFileSafe("/etc/default/jibril")
            core.info("Default environment file:")
            core.info(redactSensitive(defaultContent) ?? "No default environment file found")
        }

        core.info("Installing Jibril as a systemd service")
        await execSudo([`${INSTPATH}/jibril`, "--systemd", "install"], { preserveEnv: true })

        // Configure logging using a systemd drop-in override
        core.info("Configuring Jibril logging")
        await execSudo(["mkdir", "-p", "/etc/systemd/system/jibril.service.d"])
        const loggingConf = `[Service]
StandardError=append:/var/log/jibril.err
StandardOutput=append:/var/log/jibril.log
`

        // Configure logging using a systemd drop-in override.
        const loggingConfPath = path.join(tmpDir, "logging.conf")
        await fs.writeFile(loggingConfPath, loggingConf)
        await execSudo(["cp", loggingConfPath, "/etc/systemd/system/jibril.service.d/logging.conf"])

        // Raise the unit's stop ceiling so the shutdown event flush can
        // complete and the JSON profile gets written on heavy jobs. A
        // disabled bound is written as `infinity` rather than `0`: systemd
        // only reads `0` as "no timeout" through a legacy compatibility
        // path, and `0s` meant an immediate SIGKILL on some versions.
        const stopTimeoutSeconds = resolveStopTimeoutSeconds(getEnv(JIBRIL_STOP_TIMEOUT_ENV, ""))
        const stopTimeoutValue = stopTimeoutSeconds > 0 ? String(stopTimeoutSeconds) : "infinity"
        core.info(`Configuring Jibril stop timeout (${stopTimeoutValue})`)
        const stopTimeoutConf = `[Service]
TimeoutStopSec=${stopTimeoutValue}
`
        const stopTimeoutConfPath = path.join(tmpDir, "stop-timeout.conf")
        await fs.writeFile(stopTimeoutConfPath, stopTimeoutConf)
        await execSudo(["cp", stopTimeoutConfPath, "/etc/systemd/system/jibril.service.d/stop-timeout.conf"])

        // Verify installed files.
        if (DEBUG === "true") {
            try {
                const entries = await readdirRecursiveSafe("/etc/jibril")
                core.info("Jibril installed files:")
                core.info(entries.length > 0 ? entries.join("\n") : "No files found in /etc/jibril/")
            } catch (_) {}
            try {
                const configOutput = await readFileSafe("/etc/jibril/config.yaml")
                core.info("Jibril configuration:")
                core.info(configOutput || "No configuration file found")
            } catch (_) {}
            try {
                const policyContent = await readFileSafe("/etc/jibril/netpolicy.yaml")
                core.info("Jibril default network policy:")
                core.info(
                    policyContent ? policyContent.split("\n").slice(0, 20).join("\n") : "No network policy file found",
                )
            } catch (_) {}
        }

        if (netpolicyPath !== "") {
            core.info("Installing obtained network policy to /etc/jibril/netpolicy.yaml")
            await execSudo(["cp", "-v", netpolicyPath, "/etc/jibril/netpolicy.yaml"])

            // Verify replaced network policy.
            if (DEBUG === "true") {
                try {
                    const replacedContent = await readFileSafe("/etc/jibril/netpolicy.yaml")
                    core.info("Replaced Jibril network policy:")
                    core.info(
                        replacedContent
                            ? replacedContent.split("\n").slice(0, 20).join("\n")
                            : "No network policy file found",
                    )
                } catch (_) {}
            }
        }

        if (DEBUG === "true") {
            core.info("Reloading systemd and enabling Jibril service...")
        }

        // Reload systemd and enable Jibril service.
        await execSudo(["systemctl", "daemon-reload"])
        await execSudo(["systemctl", "enable", "jibril.service"], {
            ignoreReturnCode: true,
        })

        if (DEBUG === "true") {
            core.info("Starting Jibril service...")
        }

        // Start Jibril service, but do not fail the workflow if the daemon crashes.
        // The readiness wait times itself against this instant, so both `took`
        // and the bound cover the whole gap the job is exposed for, the start
        // call included. performance.now() is monotonic, so neither can be
        // skewed by a wall-clock step mid-run.
        const startedAt = performance.now()
        const returnCode = await execSudo(["systemctl", "start", "jibril.service"], {
            ignoreReturnCode: true,
        })

        if (returnCode !== 0) {
            return await discloseStartFailure(startContext, "the jibril service failed to start")
        }

        // From v2.17.0 on jibril writes the readiness status files the poll
        // below waits on; older sensors only get a settle window.
        if (versionAtLeast(JIBRILVER, 2, 17, 0)) {
            const readiness = await waitForJibrilReadiness(startedAt)

            if (readiness.state === "exited") {
                return await discloseStartFailure(
                    startContext,
                    `the jibril service exited early with state '${readiness.serviceState || "unknown"}'`,
                )
            }

            if (readiness.state === "not_ready") {
                // The unit is still up, so monitoring may still come online;
                // what is lost is the guarantee about this run's first steps.
                core.warning(
                    `Jibril did not report eBPF readiness within ${JIBRIL_READY_TIMEOUT_SECONDS}s ` +
                        `(${JIBRIL_EBPF_STATUS_FILE} is missing or unreadable). ` +
                        "Events from the start of this job may be missing.",
                )
            }
        } else {
            // Give the daemon a moment to settle so an immediate crash is surfaced here.
            await waitForDelay(5000)

            const serviceState = await readJibrilServiceState()
            if (serviceState !== "active") {
                return await discloseStartFailure(
                    startContext,
                    `the jibril service exited early with state '${serviceState || "unknown"}'`,
                )
            }
        }

        // Check Jibril service status.
        if (DEBUG === "true") {
            core.info("Checking Jibril service status...")
            await execSudo(["systemctl", "status", "jibril.service", "--no-pager"], {
                ignoreReturnCode: true,
            })

            core.info("Jibril systemd unit (systemctl cat):")
            try {
                const { stdout, stderr } = await execCapture("sudo", ["systemctl", "cat", "jibril.service"], {
                    ignoreReturnCode: true,
                })
                core.info(formatCapturedOutput(stdout, "(empty stdout)"))
                if (stderr !== "") {
                    core.info("systemctl cat stderr:")
                    core.info(formatCapturedOutput(stderr, "(empty stderr)"))
                }
            } catch (_) {
                core.info("(systemctl cat failed)")
            }
        }

        core.info("Jibril service started successfully")
        return true
    } catch (err) {
        return await discloseStartFailure(startContext, `setup did not complete: ${getErrorMessage(err)}`)
    } finally {
        // Clean up the temporary directory.
        if (tmpDir !== "") {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    }
}

/**
 * @typedef {{
 *   relayMode: boolean
 *   agentToken: string
 * }} GarnetCredentialLinesInput
 */

/**
 * The Garnet credential block of /etc/default/jibril (mode 600, removed in
 * the post step). A relay run writes no credential line at all, not an
 * empty one, so there is nothing to leak if the file outlives the job.
 * GARNET_SAR keeps the sensor standalone either way.
 * @param {GarnetCredentialLinesInput} input
 * @returns {string}
 */
export function buildGarnetCredentialLines(input) {
    if (input.relayMode) {
        return ""
    }

    return `GARNET_AGENT_TOKEN=${input.agentToken}\n`
}

/**
 * The matrix leg line of /etc/default/jibril. GitHub exports the leg index to
 * no environment variable, so jibril can only learn it from here. The line is
 * omitted rather than left empty when the index is unknown, because 0 is a
 * real leg and an empty value must never be read as one.
 * @param {string} jobIndex
 * @returns {string}
 */
export function buildJobIndexLine(jobIndex) {
    if (!/^\d+$/.test(jobIndex)) {
        return ""
    }

    return `GITHUB_STRATEGY_JOB_INDEX=${jobIndex}\n`
}

/**
 * @typedef {{
 *   apiURL: string
 *   apiToken: string
 * }} ResolveControlPlaneAuthInput
 */

/**
 * @typedef {{
 *   projectToken: string
 *   workflowToken: string
 *   workflowTokenExpiresAt: string
 * }} ControlPlaneAuth
 */

/**
 * A supplied `api_token` is an explicit choice of the token path, so the
 * action honours it without requesting an OIDC token first: a workflow that
 * intentionally runs without `id-token: write` must not be told on every run
 * that the permission is missing. OIDC is attempted only when no token was
 * supplied.
 * @param {ResolveControlPlaneAuthInput} input
 * @returns {Promise<ControlPlaneAuth>}
 */
export async function resolveControlPlaneAuth(input) {
    const apiToken = input.apiToken.trim()
    if (apiToken !== "") {
        core.info("Using the supplied 'api_token' for control-plane requests (OIDC exchange not attempted)")
        return {
            projectToken: apiToken,
            workflowToken: "",
            workflowTokenExpiresAt: "",
        }
    }

    const audience = resolveOIDCAudience(input.apiURL)

    const unauthenticatedControlPlaneClient = new ControlPlaneClient({
        baseURL: input.apiURL,
    })

    let exchanged
    try {
        const idToken = await getGitHubIDToken(audience)
        exchanged = await unauthenticatedControlPlaneClient.exchangeGitHubOIDCForWorkflowToken(idToken)
    } catch (error) {
        const errorMessage = getErrorMessage(error)
        const hasApiToken = input.apiToken !== ""
        if (isMissingOIDCPermissionError(errorMessage)) {
            // No 'id-token: write' — the workflow simply wasn't configured for OIDC.
            // When api_token is present this is a normal, expected fallback, not a problem.
            if (hasApiToken) {
                core.info(
                    "OIDC unavailable (no 'id-token: write' permission); using 'api_token' for control-plane auth.",
                )
            } else {
                core.warning(
                    "github: OIDC token request failed because this workflow is missing 'id-token: write' permission. Falling back to 'api_token'.",
                )
            }
        } else if (errorMessage.startsWith("OIDC token request failed")) {
            // OIDC was requested but failed for some other reason (rate limit, GH outage, etc.).
            // Worth surfacing even when api_token covers the auth, in case OIDC was intended.
            core.warning(`github: ${errorMessage}. Falling back to 'api_token'.`)
        } else {
            core.warning(`OIDC exchange failed (${errorMessage}). No 'api_token' was supplied.`)
        }

        throw missingCredentialsError()
    }

    if (isTimestampExpired(exchanged.expiresAt)) {
        core.warning("OIDC workflow token was already expired at issuance time. Retrying once.")

        try {
            const idToken = await getGitHubIDToken(audience)
            exchanged = await unauthenticatedControlPlaneClient.exchangeGitHubOIDCForWorkflowToken(idToken)
        } catch (error) {
            const errorMessage = getErrorMessage(error)
            if (errorMessage.startsWith("OIDC token request failed")) {
                core.warning(`github: ${errorMessage}.`)
            } else {
                core.warning(`OIDC exchange retry failed (${errorMessage}).`)
            }
            throw missingCredentialsError()
        }

        if (isTimestampExpired(exchanged.expiresAt)) {
            core.warning("OIDC workflow token remains expired after retry.")
            throw missingCredentialsError()
        }
    }

    core.info("Using OIDC workflow token for control-plane requests")

    return {
        projectToken: "",
        workflowToken: exchanged.workflowToken,
        workflowTokenExpiresAt: exchanged.expiresAt,
    }
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isTimestampExpired(value) {
    if (value === "") {
        return true
    }

    const expiresAtMs = Date.parse(value)
    if (Number.isNaN(expiresAtMs)) {
        return true
    }

    return expiresAtMs <= Date.now()
}

/**
 * @returns {Error}
 */
function missingCredentialsError() {
    return new Error(
        "OIDC authentication was granted but did not produce a workflow token, and the 'api_token' input resolved empty, so no credential is left for the control plane. Pass a valid Garnet API token to 'api_token' as a fallback, or resolve the OIDC failure reported above.",
    )
}

// Accepted jibril_version shapes: `latest` or a release tag such as v0.0,
// v2.16.0, 2.16.0, or v2.17.0-rc.1. Anything else is rejected before the
// value reaches the release download URL.
const JIBRIL_VERSION_PATTERN = /^v?\d+\.\d+(\.\d+)?(-[A-Za-z0-9.]+)?$/

/**
 * Rejects jibril_version values that do not name a release: the version is
 * interpolated into the release download URL, so a free-form value could
 * point the root-executed binary at an arbitrary URL path.
 * @param {string} version
 * @returns {string}
 */
export function validateJibrilVersion(version) {
    if (version === "latest" || JIBRIL_VERSION_PATTERN.test(version)) {
        return version
    }

    throw new Error(`Invalid jibril_version '${version}': expected 'latest' or a release version such as 'v2.16.0'.`)
}

/**
 * Requires the API URL to be https (http is allowed for localhost only), so
 * tokens are never sent in cleartext to a remote host.
 * @param {string} value
 * @returns {string}
 */
export function validateApiURL(value) {
    let parsed
    try {
        parsed = new URL(value)
    } catch (_) {
        throw new Error(`Invalid api_url '${value}': not a valid URL.`)
    }

    if (parsed.protocol === "https:") {
        return value
    }

    const isLoopbackHost =
        parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1"
    if (parsed.protocol === "http:" && isLoopbackHost) {
        return value
    }

    throw new Error(`Invalid api_url '${value}': must use https (http is allowed for localhost only).`)
}

const NETPOLICY_MAX_BYTES = 1024 * 1024

/**
 * Sanity-checks the network policy fetched from the control plane before it
 * is written under /etc/jibril: it must be non-empty printable YAML text of
 * bounded size.
 * @param {string} content
 * @returns {string}
 */
export function validateNetworkPolicyYAML(content) {
    if (typeof content !== "string" || content.trim() === "") {
        throw new Error("Network policy from the control plane is empty.")
    }

    if (Buffer.byteLength(content, "utf8") > NETPOLICY_MAX_BYTES) {
        throw new Error("Network policy from the control plane exceeds the 1 MiB size bound.")
    }

    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(content)) {
        throw new Error("Network policy from the control plane contains control characters.")
    }

    return content
}

/**
 * @param {string} inputVersion
 * @param {string} actionRef
 */
export function resolveJibrilVersion(inputVersion, actionRef) {
    const v = String(inputVersion || "").trim()
    if (v) return v

    const ref = String(actionRef || "")
        .trim()
        .replace(/^refs\/tags\//, "")
    // Keep tag behavior stable:
    // - action@v0 -> daily builds (v0.0)
    // - action@v2 -> stable release (pinned)
    // - action@v1 stays pinned (do not change)
    if (ref === "v0") return "v0.0"
    if (ref === "v1") return "v2.10.4"
    if (ref === "v2") return JIBRIL_STABLE_VERSION

    // Every other ref (branch/SHA/exact tag) gets the same stable pin as v2:
    // a root eBPF binary must not change under an unchanged action ref.
    return JIBRIL_STABLE_VERSION
}

/**
 * GitHub redirects /releases/latest to the tag page, so the tag comes from the
 * Location header with no body download.
 * @returns {Promise<string>}
 */
async function resolveLatestJibrilTag() {
    const client = new HttpClient("garnet-action", undefined, { allowRedirects: false })
    const response = await client.head(`${JIBRIL_RELEASES_URL}/latest`)
    response.message.resume()

    const location = response.message.headers.location ?? ""
    const match = /\/releases\/tag\/([\w.+-]+)$/.exec(location)
    if (match === null) {
        const statusCode = response.message.statusCode ?? 0
        throw new Error(`Failed to resolve the latest jibril release tag (HTTP ${statusCode})`)
    }

    const [, tag = ""] = match
    core.info(`Resolved jibril 'latest' to ${tag}`)
    return tag
}

/**
 * Returns the path of the verified binary. `tag` is always concrete: "latest"
 * is resolved before this is called.
 * @param {string} tag
 * @param {string} tmpDir
 * @returns {Promise<string>}
 */
async function downloadJibril(tag, tmpDir) {
    const releaseURL = `${JIBRIL_RELEASES_URL}/download/${tag}`
    const binaryPath = path.join(tmpDir, JIBRIL_BINARY)

    // From v2.17.0 on a release ships the signed bundle; older releases only
    // offer the bare `jibril` asset.
    if (!versionAtLeast(tag, 2, 17, 0)) {
        const binaryURL = `${releaseURL}/${JIBRIL_BINARY}`
        core.info(`Downloading jibril: ${binaryURL}`)
        await downloadFile(binaryURL, binaryPath)
        core.saveState("sensorBundle", "unavailable")
        core.saveState("sensorAttestation", "unavailable")
        return binaryPath
    }

    const archiveName = `jibril-${tag}-linux-x86_64.tar.gz`
    const archiveURL = `${releaseURL}/${archiveName}`
    const archivePath = path.join(tmpDir, archiveName)
    const bundleDir = path.join(tmpDir, "bundle")

    core.info(`Downloading jibril: ${archiveURL}`)
    await downloadFile(archiveURL, archivePath)

    await fs.mkdir(bundleDir, { recursive: true })
    await exec.exec("tar", ["-xzf", archivePath, "-C", bundleDir])
    await verifyJibrilBundle(bundleDir, tag)
    core.saveState("sensorBundle", "matched")
    core.saveState("sensorAttestation", await verifyJibrilAttestation(path.join(bundleDir, JIBRIL_BINARY)))
    await fs.rename(path.join(bundleDir, JIBRIL_BINARY), binaryPath)

    return binaryPath
}

/**
 * Proves the bundle is self-consistent and belongs to `tag`. Authenticity is
 * verifyJibrilAttestation's job.
 * @param {string} bundleDir
 * @param {string} tag
 * @returns {Promise<void>}
 */
export async function verifyJibrilBundle(bundleDir, tag) {
    const binaryDigest = await verifySignedPayload(bundleDir, JIBRIL_BINARY)
    const checksumsDigest = await verifySignedPayload(bundleDir, JIBRIL_CHECKSUMS)
    await verifySignedPayload(bundleDir, JIBRIL_MANIFEST)

    const checksums = parseChecksums(await fs.readFile(path.join(bundleDir, JIBRIL_CHECKSUMS), "utf8"))
    assertSha256(JIBRIL_BINARY, binaryDigest, checksums.get(JIBRIL_BINARY), JIBRIL_CHECKSUMS)

    const manifest = parseReleaseManifest(await fs.readFile(path.join(bundleDir, JIBRIL_MANIFEST), "utf8"))
    if (manifest.tag !== tag) {
        throw new Error(`jibril release bundle is for ${manifest.tag}, expected ${tag}`)
    }
    assertSha256(JIBRIL_BINARY, binaryDigest, manifest.subjects.get(JIBRIL_BINARY), JIBRIL_MANIFEST)
    assertSha256(JIBRIL_CHECKSUMS, checksumsDigest, manifest.subjects.get(JIBRIL_CHECKSUMS), JIBRIL_MANIFEST)

    core.info(`Verified the jibril bundle digests for ${tag}`)
}

/**
 * Checks a payload against the digest its detached Sigstore bundle signed, and
 * returns that digest.
 * @param {string} bundleDir
 * @param {string} name
 * @returns {Promise<string>}
 */
async function verifySignedPayload(bundleDir, name) {
    const signatureName = `${name}${SIGSTORE_SUFFIX}`
    const payloadPath = path.join(bundleDir, name)
    const signaturePath = path.join(bundleDir, signatureName)

    for (const filePath of [payloadPath, signaturePath]) {
        if (!(await pathExists(filePath))) {
            throw new Error(`jibril release bundle is missing ${path.basename(filePath)}`)
        }
    }

    const digest = await fileSha256(payloadPath)
    const signedDigest = readSignedDigest(await fs.readFile(signaturePath, "utf8"))
    assertSha256(name, digest, signedDigest, signatureName)

    return digest
}

/**
 * Establishes authenticity: `gh` checks the Sigstore signature, that the signer
 * is the jibril release workflow, and transparency-log inclusion. It is
 * preinstalled on GitHub-hosted runners and reads GITHUB_TOKEN from the
 * environment; when either is absent we warn rather than fail so self-hosted
 * runners keep working.
 * @param {string} binaryPath
 * @returns {Promise<"signed" | "skipped_no_token" | "skipped_no_gh">} what the Step Summary reports
 */
async function verifyJibrilAttestation(binaryPath) {
    if (getEnv("GITHUB_TOKEN", "") === "") {
        core.warning("github_token is unset: skipping jibril attestation verification.")
        return "skipped_no_token"
    }

    if (!(await isCommandAvailable("gh"))) {
        core.warning("gh CLI is unavailable: skipping jibril attestation verification.")
        return "skipped_no_gh"
    }

    const args = [
        "attestation",
        "verify",
        binaryPath,
        "--repo",
        JIBRIL_RELEASES_REPO,
        "--predicate-type",
        JIBRIL_ATTESTATION_PREDICATE,
        "--signer-workflow",
        JIBRIL_SIGNER_WORKFLOW,
    ]
    const exitCode = await exec.exec("gh", args, { ignoreReturnCode: true })
    if (exitCode !== 0) {
        throw new Error(`Attestation verification failed for ${JIBRIL_BINARY}: gh exited ${exitCode}`)
    }

    core.info(`Verified the jibril attestation signed by ${JIBRIL_SIGNER_WORKFLOW}`)
    return "signed"
}

/**
 * @param {string} command
 * @returns {Promise<boolean>}
 */
async function isCommandAvailable(command) {
    try {
        const exitCode = await exec.exec(command, ["--version"], { ignoreReturnCode: true, silent: true })
        return exitCode === 0
    } catch (_) {
        return false
    }
}

/**
 * @param {string} name
 * @param {string} actual
 * @param {string|undefined} expected  absent when `source` never recorded it
 * @param {string} source
 * @returns {void}
 */
function assertSha256(name, actual, expected, source) {
    if (expected === undefined) {
        throw new Error(`${source} records no sha256 for ${name}`)
    }
    if (expected !== actual) {
        throw new Error(`sha256 mismatch for ${name}: ${source} expects ${expected}, got ${actual}`)
    }
}

/**
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function fileSha256(filePath) {
    const hash = createHash("sha256")
    await pipeline(createReadStream(filePath), hash)
    return hash.digest("hex")
}

/**
 * Reads `<sha256>  <filename>` lines into digests keyed by filename.
 * @param {string} checksumsText
 * @returns {Map<string, string>}
 */
function parseChecksums(checksumsText) {
    /** @type {Map<string, string>} */
    const digests = new Map()
    for (const line of checksumsText.split("\n")) {
        const match = /^([a-f0-9]{64})\s+\*?(\S+)$/i.exec(line.trim())
        if (match === null) continue

        const [, digest = "", name = ""] = match
        digests.set(name, digest.toLowerCase())
    }
    return digests
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isSha256(value) {
    return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value)
}

/**
 * These bundles sign the raw blob, so the digest sits in `messageSignature`,
 * base64-encoded.
 * @param {string} bundleText
 * @returns {string}
 */
function readSignedDigest(bundleText) {
    try {
        const bundle = JSON.parse(bundleText)
        const encoded = bundle?.messageSignature?.messageDigest?.digest
        if (typeof encoded !== "string") {
            throw new Error("missing messageSignature.messageDigest.digest")
        }

        const digest = Buffer.from(encoded, "base64").toString("hex")
        if (!isSha256(digest)) {
            throw new Error("messageSignature.messageDigest.digest is not a sha256")
        }
        return digest
    } catch (error) {
        throw new Error(`Invalid Sigstore bundle: ${getErrorMessage(error)}`)
    }
}

/**
 * @typedef {Object} JibrilReleaseManifest
 * @prop {string} tag
 * @prop {Map<string, string>} subjects  sha256 by payload name
 */

/**
 * @param {string} manifestText
 * @returns {JibrilReleaseManifest}
 */
function parseReleaseManifest(manifestText) {
    try {
        const manifest = JSON.parse(manifestText)

        const tag = manifest?.release?.tag
        if (typeof tag !== "string" || tag === "") {
            throw new Error("missing release.tag")
        }

        if (!Array.isArray(manifest?.subjects)) {
            throw new Error("missing subjects")
        }

        /** @type {Map<string, string>} */
        const subjects = new Map()
        for (const subject of manifest.subjects) {
            const name = subject?.name
            const sha256 = subject?.sha256
            if (typeof name === "string" && isSha256(sha256)) {
                subjects.set(name, sha256.toLowerCase())
            }
        }

        return { tag, subjects }
    } catch (error) {
        throw new Error(`Invalid ${JIBRIL_MANIFEST}: ${getErrorMessage(error)}`)
    }
}

/**
 * Resolves the stop ceiling written into the unit's drop-in. An explicit
 * integer wins, where zero or negative means "no bound at all"; anything
 * unset or unparsable falls back to the default.
 * @param {string} overrideValue
 * @returns {number} seconds, or 0 when the bound is disabled
 */
export function resolveStopTimeoutSeconds(overrideValue) {
    const text = String(overrideValue === undefined || overrideValue === null ? "" : overrideValue).trim()
    if (!/^-?\d+$/.test(text)) {
        return DEFAULT_JIBRIL_STOP_TIMEOUT_SECONDS
    }

    const parsed = Number.parseInt(text, 10)
    if (!Number.isSafeInteger(parsed)) {
        return DEFAULT_JIBRIL_STOP_TIMEOUT_SECONDS
    }

    return parsed > 0 ? parsed : 0
}

/**
 * @typedef {object} JibrilReadiness
 * @property {"ready" | "not_ready" | "exited"} state
 * @property {string} serviceState - systemd's view, read only while readiness is still pending
 */

/**
 * Waits until jibril reports that its eBPF layer is attached, which is the
 * first instant at which the sensor is capturing events. Each poll also asks
 * systemd whether the unit is still up, so a sensor that dies during startup
 * is reported immediately instead of after the full bound.
 * @param {number} startedAt - performance.now() reading taken before the `systemctl start` call
 * @returns {Promise<JibrilReadiness>}
 */
async function waitForJibrilReadiness(startedAt) {
    core.info(`Waiting up to ${JIBRIL_READY_TIMEOUT_SECONDS}s for Jibril to report eBPF readiness`)

    const deadline = startedAt + JIBRIL_READY_TIMEOUT_SECONDS * 1000

    for (;;) {
        const status = parseJibrilStatus(await readRootFile(JIBRIL_EBPF_STATUS_FILE))
        if (status !== null) {
            reportJibrilReadiness(status, performance.now() - startedAt)
            return { state: "ready", serviceState: "active" }
        }

        const serviceState = await readJibrilServiceState()
        if (serviceState !== "active" && serviceState !== "activating") {
            return { state: "exited", serviceState }
        }

        if (performance.now() >= deadline) {
            return { state: "not_ready", serviceState }
        }

        await waitForDelay(JIBRIL_READY_POLL_INTERVAL_MS)
    }
}

/**
 * @param {JibrilStatus} status
 * @param {number} elapsedMs - time from the start call to the sensor being ready
 * @returns {void}
 */
function reportJibrilReadiness(status, elapsedMs) {
    core.info(`Jibril eBPF readiness: took=${elapsedMs.toFixed(3)}ms, ${formatJibrilStatusSummary(status)}`)

    // The readiness file always carries the eBPF block, and jibril reports
    // itself degraded exactly when a stage failed, so the counters carry
    // everything its status value would add.
    const ebpf = status.ebpf
    if (ebpf === null) {
        return
    }

    const ebpfErrors = formatEbpfErrors(ebpf.errors)
    if (ebpfErrors === "") {
        return
    }

    // The kernel's gaps are where most attach failures come from, and it
    // cannot change under a running sensor, so this is the place to say so.
    const parts = [`Jibril attached with eBPF errors (${ebpfErrors})`]
    const kernelGaps = formatKernelGaps(status.kernel)
    if (kernelGaps !== "") {
        parts.push(kernelGaps)
    }
    parts.push("some runtime events will be missing for this run")
    core.warning(parts.join("; "))

    const attachFailures = formatAttachFailures(ebpf.errors.attachFailures)
    if (attachFailures !== "") {
        core.info(`Jibril could not attach: ${attachFailures}`)
    }
}

/**
 * @returns {Promise<string>}
 */
async function readJibrilServiceState() {
    const { stdout } = await execCapture("sudo", ["systemctl", "is-active", "jibril.service"], {
        ignoreReturnCode: true,
    })

    return stdout
}

/**
 * jibril writes its status files as root. An absent or unreadable file is a
 * normal intermediate state while polling, so it reads as empty content.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function readRootFile(filePath) {
    try {
        const { stdout } = await execCapture("sudo", ["cat", filePath], { ignoreReturnCode: true })
        return stdout
    } catch {
        return ""
    }
}

/**
 * This function executes a command and returns captured stdout/stderr.
 * @param {string} command
 * @param {string[]=} args
 * @param {ExecOptions=} options
 * @returns {Promise<ExecCaptureResult>}
 */
async function execCapture(command, args, options = {}) {
    let stdout = ""
    let stderr = ""
    await exec.exec(command, args, {
        silent: options.silent ?? true,
        ...options,
        listeners: {
            stdout: data => {
                stdout += data.toString()
                options.listeners?.stdout?.(data)
            },
            stderr: data => {
                stderr += data.toString()
                options.listeners?.stderr?.(data)
            },
        },
    })
    return {
        stdout: stdout.trim(),
        stderr: stderr.trim(),
    }
}

/**
 * Reads a file only root can open, such as the mode 600 /etc/default/jibril.
 * Reading it as the runner user always fails with EACCES, which previously
 * surfaced as "No default environment file found" for a file that was there.
 * @param {string} filePath
 * @returns {Promise<string | null>}
 */
async function readRootFileSafe(filePath) {
    const result = await exec.getExecOutput("sudo", ["cat", filePath], {
        silent: true,
        ignoreReturnCode: true,
    })
    if (result.exitCode !== 0) return null
    return result.stdout.trim()
}

const JIBRIL_PRESERVED_ENV_NAME_PATTERN = /^(?:(?:GARNET|JIBRIL|GITHUB|RUNNER|AI)_[A-Z0-9_]+|CI|DEBUG)$/

/**
 * Builds the `--preserve-env=...` flag for `sudo` from the given environment.
 *
 * Ubuntu 26.04 replaced classic `sudo` with `sudo-rs`, which ignores `-E` and
 * strips the caller's environment unless variable names are listed explicitly
 * with `--preserve-env=VAR1,VAR2,...` (supported by both `sudo` and `sudo-rs`).
 * Only the variable names Jibril and the action use are forwarded, so neither
 * restricted loader variables nor unrelated workflow secrets cross into root.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function buildSudoPreserveEnvFlag(env = process.env) {
    const names = Object.keys(env)
        .filter(
            name => name !== "GARNET_API_TOKEN" && env[name] !== undefined && JIBRIL_PRESERVED_ENV_NAME_PATTERN.test(name),
        )
        .sort()

    if (names.length === 0) {
        return ""
    }

    return `--preserve-env=${names.join(",")}`
}

/**
 * @typedef {object} BuildSudoArgsOptions
 * @property {boolean} [preserveEnv]
 * @property {NodeJS.ProcessEnv} [env]
 */

/**
 * @param {string[]} args
 * @param {BuildSudoArgsOptions} [options]
 * @returns {string[]}
 */
export function buildSudoArgs(args, options = {}) {
    if (options.preserveEnv !== true) {
        return [...args]
    }

    const preserveEnvFlag = buildSudoPreserveEnvFlag(options.env ?? process.env)
    if (preserveEnvFlag === "") {
        return [...args]
    }

    return [preserveEnvFlag, ...args]
}

/**
 * @typedef {object} ExecSudoOptions
 * @property {boolean} [preserveEnv]
 * @property {boolean} [ignoreReturnCode]
 * @property {boolean} [silent]
 * @property {import("@actions/exec").ExecListeners} [listeners]
 */

/**
 * This function executes a command with sudo.
 * @param {string[]} args
 * @param {ExecSudoOptions=} options
 */
async function execSudo(args, options = {}) {
    const sudoArgs = buildSudoArgs(args, { preserveEnv: options.preserveEnv === true })
    if (getEnv("DEBUG") === "true") {
        core.debug(`$ sudo ${sudoArgs.join(" ")}`)
    }
    /** @type {ExecOptions} */
    const execOptions = {}
    if (options.ignoreReturnCode !== undefined) {
        execOptions.ignoreReturnCode = options.ignoreReturnCode
    }
    if (options.silent !== undefined) {
        execOptions.silent = options.silent
    }
    if (options.listeners !== undefined) {
        execOptions.listeners = options.listeners
    }
    return exec.exec("sudo", sudoArgs, execOptions)
}

/**
 * @typedef {Object} DownloadOptions
 * @prop {number=} [maxRedirects] - Maximum number of redirects to follow (default: 10)
 * @prop {number=} [timeoutMs] - Request timeout in milliseconds (default: 60000)
 * @prop {boolean=} [enforceHttps] - Whether to enforce HTTPS URLs (default: true)
 */

/**
 * This function downloads a file from a URL to a destination path.
 * @param {string} url
 * @param {string} destPath
 * @param {DownloadOptions=} opts
 * @returns {Promise<void>}
 */
async function downloadFile(url, destPath, opts = {}) {
    const { maxRedirects = 10, timeoutMs = 60_000, enforceHttps = true } = opts
    const requestURL = String(url || "")

    if (enforceHttps && !requestURL.startsWith("https://")) {
        throw new Error(`Refusing to download over non-HTTPS: ${requestURL}`)
    }

    const client = new HttpClient("garnet-action", undefined, {
        allowRedirects: true,
        maxRedirects,
        socketTimeout: timeoutMs,
    })

    try {
        const response = await client.get(requestURL)
        const statusCode = response.message.statusCode ?? 0

        if (statusCode !== 200) {
            response.message.resume()
            throw new Error(`Failed to download ${requestURL}: HTTP ${statusCode}`)
        }

        await pipeline(response.message, createWriteStream(destPath, { mode: 0o600 }))
    } catch (error) {
        await fs.rm(destPath, { force: true }).catch(() => {})
        throw error
    }
}

// Returns the first non-internal IPv4 address from network interfaces.
function getFirstIpv4() {
    const ifaces = os.networkInterfaces()
    for (const addrs of Object.values(ifaces)) {
        if (!addrs) {
            continue
        }
        for (const addr of addrs) {
            if (addr.family === "IPv4" && !addr.internal) {
                return addr.address
            }
        }
    }
    return null
}

/**
 * @param {NodeJS.Platform} platform
 * @returns {string}
 */
function normalizeAgentOs(platform) {
    if (platform === "win32") {
        return "windows"
    }

    return platform
}

/**
 * @param {string} arch
 * @returns {string}
 */
function normalizeAgentArch(arch) {
    if (arch === "x64") {
        return "amd64"
    }

    if (arch === "arm64") {
        return "arm64"
    }

    return arch
}

/**
 * Reads a file, returns null on permission error or missing file.
 * @param {string} filePath
 */
async function readFileSafe(filePath) {
    try {
        return (await fs.readFile(filePath, "utf8")).trim()
    } catch (_) {
        return null
    }
}

/**
 * Recursively lists files under a directory. Returns [] on error.
 * @param {string} dirPath
 */
async function readdirRecursiveSafe(dirPath) {
    try {
        const entries = await fs.readdir(dirPath, { recursive: true })
        return Array.isArray(entries) ? entries : []
    } catch (_) {
        return []
    }
}

/**
 * Redacts sensitive env vars from debug output (tokens, API keys).
 * @param {string|null} text
 */
function redactSensitive(text) {
    if (typeof text !== "string") return text
    return redactString(text)
}

/**
 * @param {string|null} text
 * @param {string} emptyMessage
 */
function formatCapturedOutput(text, emptyMessage) {
    const redacted = redactSensitive(text)
    if (redacted === null || redacted === "") {
        return emptyMessage
    }
    return redacted
}

/**
 * @typedef {object} StartContext
 * @property {string} apiURL
 * @property {string} agentToken
 */

/**
 * A sensor that never started leaves no profile, so the coverage gap has to
 * be disclosed here: the job stays green (fail-open) while the gap is made
 * visible in the job log, in the Job Summary, and — when the agent was
 * already registered — in the control plane as a `start_failed` stop, which
 * resolves the run's pending state.
 * @param {StartContext} context
 * @param {string} reason
 * @returns {Promise<false>}
 */
async function discloseStartFailure(context, reason) {
    const boundedReason = truncateHead(redactSensitive(reason) ?? "", START_FAILURE_REASON_MAX_CHARS)
    core.warning(
        `Jibril did not start: ${boundedReason}. The workflow continues without runtime monitoring for this job.`,
    )

    const diagnostics = await collectStartDiagnostics()
    const failure = { reason: boundedReason, diagnostics }

    await dumpJibrilLogs()
    await appendStartFailureSummary(failure)

    // Written unconditionally so the relay path can include it in the
    // envelope's stopped.detail even when there is no agent token.
    core.saveState("startFailureReason", formatStartFailureDetail(failure))

    if (context.agentToken === "") {
        core.info("control plane: no agent registered for this job, start failure not reported")
        return false
    }

    try {
        const client = new ControlPlaneClient({ baseURL: context.apiURL, agentToken: context.agentToken })
        const request = buildStartFailedRequest(failure)
        await client.reportAgentStopped(request)
        core.info("control plane: reported agent stop (reason=start_failed, profile=missing)")
    } catch (error) {
        core.info(`control plane: start failure report skipped: ${getErrorMessage(error)}`)
    }

    return false
}

/**
 * Bounded, redacted evidence of why the sensor did not start. The unit state
 * and journal come from systemd; the sensor's own reason lands in
 * /var/log/jibril.err because the runtime status file is only written once
 * the main loop is entered.
 * @returns {Promise<import("./start-failure.js").StartFailureDiagnostics>}
 */
async function collectStartDiagnostics() {
    const unitState = await readJibrilUnitState()
    const journal = await captureCommandTail(["journalctl", "-u", "jibril.service", "-n", "30", "--no-pager"])
    const sensorLog = await captureCommandTail(["tail", "-n", "30", "/var/log/jibril.err"])
    return { unitState, journal, sensorLog }
}

/**
 * @param {string[]} args
 * @returns {Promise<string>}
 */
async function captureCommandTail(args) {
    try {
        const { stdout } = await execCapture("sudo", args, { ignoreReturnCode: true })
        return truncateTail(redactSensitive(stdout) ?? "", START_FAILURE_EXCERPT_MAX_CHARS)
    } catch (_) {
        return ""
    }
}

/**
 * @param {import("./start-failure.js").StartFailure} failure
 * @returns {Promise<void>}
 */
async function appendStartFailureSummary(failure) {
    const summaryFile = getEnv("GITHUB_STEP_SUMMARY")
    if (summaryFile === "") {
        return
    }
    try {
        await fs.appendFile(summaryFile, `\n${renderStartFailureSummary(failure)}\n`)
    } catch (error) {
        core.info(`job summary not written: ${getErrorMessage(error)}`)
    }
}

// Dumps jibril stdout/stderr and journalctl when jibril fails in debug mode.
async function dumpJibrilLogs() {
    if (getEnv("DEBUG") !== "true") {
        return
    }

    /** @type {[string, string][]} */
    const logPaths = [
        ["/var/log/jibril.log", "Jibril stdout"],
        ["/var/log/jibril.err", "Jibril stderr"],
    ]
    for (const [logPath, label] of logPaths) {
        try {
            const { stdout, stderr } = await execCapture("sudo", ["cat", logPath], {
                ignoreReturnCode: true,
            })
            core.info(`--- ${label} (${logPath}) ---`)
            core.info(formatCapturedOutput(stdout, "(empty or file not found)"))
            if (stderr !== "") {
                core.info(`--- ${label} stderr (${logPath}) ---`)
                core.info(formatCapturedOutput(stderr, "(empty stderr)"))
            }
        } catch (_) {
            core.info(`--- ${label}: failed to read ---`)
        }
    }
    try {
        core.info("--- systemctl status ---")
        const { stdout, stderr } = await execCapture("sudo", ["systemctl", "status", "jibril.service", "--no-pager"], {
            ignoreReturnCode: true,
        })
        core.info(formatCapturedOutput(stdout, "(empty or failed)"))
        if (stderr !== "") {
            core.info("--- systemctl status stderr ---")
            core.info(formatCapturedOutput(stderr, "(empty stderr)"))
        }
    } catch (_) {}
    try {
        core.info("--- journalctl (last 50 lines) ---")
        const { stdout, stderr } = await execCapture(
            "sudo",
            ["journalctl", "-u", "jibril.service", "-n", "50", "--no-pager"],
            {
                ignoreReturnCode: true,
            },
        )
        core.info(formatCapturedOutput(stdout, "(empty or failed)"))
        if (stderr !== "") {
            core.info("--- journalctl stderr ---")
            core.info(formatCapturedOutput(stderr, "(empty stderr)"))
        }
    } catch (_) {}
}
