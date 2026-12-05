import * as core from "@actions/core"
import * as exec from "@actions/exec"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import { randomUUID } from "node:crypto"
import {
    firstNonEmptyString,
    getEnv,
    getErrorMessage,
    isSupportedArch,
    isSupportedPlatform,
    pathExists,
    waitForDelay,
} from "./shared.js"
import { getProfileJobName } from "./github-context.js"
import { takeProjectTokenInput } from "./project-token.js"
import { buildRunArtifact, readProfileJobIndex, resolveRunArtifactName, uploadRunArtifact } from "./run-artifact.js"
import { readJibrilUnitState } from "./jibril-unit-state.js"
import { ControlPlaneClient } from "./control-plane/client.js"
import { uploadJibrilArtifacts } from "./post-artifacts.js"
import { buildReportLink, getDefaultJsonProfileFile, resolveAppBaseURL } from "./report-link.js"
import { profilePermalink, renderStepSummary, summarizeProfile } from "./runtime-review.js"
import { appendUnrecordedSummary } from "./job-summary.js"
import { getGitHubIDToken, resolveOIDCAudience } from "./oidc.js"
import { parseSystemdTimespanSeconds } from "./systemd-timespan.js"
import { redactString } from "./redact.js"
import { classifyProfileContent } from "./post-profile-state.js"
import { classifyAgentStop, formatAgentStopDetail } from "./post-signal.js"
import { resolveJobStatusFromGitHub } from "./github-job-status.js"
import { resolveStopTimeoutFromSettings, resolveStopTimeoutFromUnit } from "./post-stop-timeout.js"
import { versionAtLeast } from "./jibril-version.js"
import { annotateDeliveryFailure } from "./delivery-annotations.js"
import { buildRecordingContext } from "./recording-context.js"
import {
    JIBRIL_RUN_STATUS_FILE,
    formatAttachFailures,
    formatEbpfErrors,
    formatJibrilStatusSummary,
    parseJibrilStatus,
} from "./jibril-status.js"

/** @typedef {import("./post-profile-state.js").LoadedProfile} LoadedProfile */
/** @typedef {import("./post-profile-state.js").ProfileResult} ProfileResult */
/** @typedef {import("./post-profile-state.js").RootFileStat} RootFileStat */
/** @typedef {import("./post-signal.js").JibrilUnitState} JibrilUnitState */
/** @typedef {import("./post-signal.js").AgentStopEvidence} AgentStopEvidence */
/** @typedef {import("./github-job-status.js").JobStatusResolution} JobStatusResolution */
/** @typedef {import("./control-plane/types.js").AgentStoppedRequest} AgentStoppedRequest */
/** @typedef {import("./control-plane/types.js").AgentStoppedJibrilFields} AgentStoppedJibrilFields */
/** @typedef {import("./control-plane/types.js").CreateAgentRequest} CreateAgentRequest */
/** @typedef {import("./jibril-status.js").JibrilStatus} JibrilStatus */

/**
 * Everything the post step observed about how the sensor stopped, from which
 * the control-plane signal is derived.
 * @typedef {object} AgentStopObservations
 * @property {string} agentToken
 * @property {JibrilUnitState | null} unitStateBeforeStop
 * @property {JibrilUnitState | null} unitStateAfterStop
 * @property {"completed" | "timed_out"} stopOutcome
 * @property {boolean} forceStopped
 * @property {number} stopTimeoutSeconds
 * @property {ProfileResult} profileResult
 * @property {JibrilStatus | null} runStatus
 */

const JSON_PROFILE_LABEL = "JSON profile"
const DOCS_URL = "https://github.com/garnet-org/action#readme"

// On stop, jibril reprocesses every remaining task and flow and writes the
// JSON profile only when that flush completes, so on long jobs
// `systemctl stop` can block for several minutes. The unit itself bounds the
// flush (TimeoutStopSec, raised by the main step's drop-in; systemd SIGKILLs
// past it), so the post
// step waits for the stop to complete — aligned to the unit's own deadline
// plus a small grace — rather than abandoning a still-deactivating service
// and losing the profile. The `stop_timeout_seconds` input is the supported
// knob; this env var stays as an advanced escape hatch and is used verbatim.
const STOP_TIMEOUT_ENV = "GARNET_POST_STOP_TIMEOUT_SECONDS"
const STOP_TIMEOUT_INPUT = "stop_timeout_seconds"

const PROFILE_WAIT_ENV = "GARNET_POST_PROFILE_WAIT_SECONDS"
const DEFAULT_PROFILE_WAIT_SECONDS = 60
const PROFILE_POLL_INTERVAL_MS = 5000
const STOP_TIMED_OUT_EXIT_CODE = 124

// This is the post step for the action. It is called by the GitHub Actions
// runtime. It stops the Jibril service so the daemon flushes all pending events
// and writes the JSON profile before we read it. It then renders the Garnet
// Garnet Execution Summary (Step Summary) from the Execution Profile. The Runtime Review PR
// comment is published by the Garnet GitHub App, not by this action.

async function run() {
    const platform = os.platform()
    if (!isSupportedPlatform(platform)) {
        core.info(`Garnet runtime monitoring requires Linux (eBPF-based). Skipping post step on ${platform}.`)
        return
    }

    const arch = os.arch()
    if (!isSupportedArch(arch)) {
        core.info(
            `Garnet runtime monitoring requires x86_64 (jibril is only available for amd64). Skipping post step on ${arch}.`,
        )
        return
    }

    try {
        const projectToken = takeProjectTokenInput()
        const jibrilStarted = core.getState("jibrilStarted") === "true"
        const agentID = core.getState("agentID")
        const agentToken = core.getState("agentToken")
        const jsonProfilerFile = firstNonEmptyString(core.getState("jsonProfilerFile"), getDefaultJsonProfileFile())

        if (agentToken !== "") {
            core.setSecret(agentToken)
        }

        // Remove secrets from disk (best-effort). Important for self-hosted runners.
        await exec.exec("sudo", ["rm", "-f", "/etc/default/jibril"], {
            ignoreReturnCode: true,
        })

        const relayAgent = readRelayAgent()

        if (!jibrilStarted) {
            core.info("Jibril did not start in the main step, skipping post-step runtime processing.")
            if (relayAgent !== null) {
                await relayRunArtifact(relayAgent, null, buildStartFailedStopped())
            }
            return
        }

        // Read before the stop as well: it is the only way to tell a sensor
        // that had already crashed from one we timed out waiting on.
        const unitStateBeforeStop = await readJibrilUnitState()
        logJibrilUnitState("jibril service state before stop", unitStateBeforeStop)

        // Stop the Jibril service and wait for the stop to complete so the
        // daemon flushes all pending events and writes the JSON profile. The
        // wait is aligned to the unit's own stop deadline (TimeoutStopSec)
        // plus a grace period, because the profile is written only when the
        // flush completes: abandoning a still-deactivating service loses it.
        const stopTimeoutSeconds = await resolvePostStopTimeoutSeconds()
        let stopArgs = ["systemctl", "stop", "jibril.service"]
        if (stopTimeoutSeconds > 0) {
            stopArgs = ["timeout", `${stopTimeoutSeconds}s`, ...stopArgs]
            core.info(`stopping jibril service (waiting up to ${stopTimeoutSeconds}s for the event flush to complete)`)
        } else {
            core.info("stopping jibril service (flush bound disabled, waiting for the event flush to complete)")
        }

        const stopStart = Date.now()
        const stopExitCode = await exec.exec("sudo", stopArgs, {
            ignoreReturnCode: true,
        })
        const stopOutcome = stopExitCode === STOP_TIMED_OUT_EXIT_CODE ? "timed_out" : "completed"
        core.info(`jibril service stop finished in ${Math.round((Date.now() - stopStart) / 1000)}s`)

        const profileWaitSeconds = parsePositiveInteger(getEnv(PROFILE_WAIT_ENV), DEFAULT_PROFILE_WAIT_SECONDS)
        if (stopOutcome === "timed_out") {
            core.info(
                `jibril was still flushing its event backlog after ${stopTimeoutSeconds}s (set the ${STOP_TIMEOUT_INPUT} input to change the bound); ` +
                    `waiting up to ${profileWaitSeconds}s more for the ${JSON_PROFILE_LABEL} at ${jsonProfilerFile}`,
            )
        }

        // The profile file is written by the daemon as its final act before
        // exiting; a short poll covers the race between the stop returning
        // and the file landing on disk.
        const appeared = await waitForRootFile(jsonProfilerFile, profileWaitSeconds * 1000)
        if (!appeared) {
            core.info(`${JSON_PROFILE_LABEL} was not written within the bounded wait: ${jsonProfilerFile}`)
        }

        let forceStopped = false
        if (stopOutcome === "timed_out") {
            await forceStopJibril()
            forceStopped = true
        }

        const unitStateAfterStop = await readJibrilUnitState()
        logJibrilUnitState("jibril service state", unitStateAfterStop)

        // From v2.17.0 on jibril writes a status file before its event loop,
        // and that startup snapshot still stands once the sensor has stopped.
        // Older sensors write no file at all, so their silence says nothing.
        let runStatus = null
        if (versionAtLeast(core.getState("jibrilVersion"), 2, 17, 0)) {
            runStatus = await reportJibrilRunStatus()
        }

        // Upload jibril logs as artifacts when debug is enabled (only after service stops).
        // Get the debug state from the main.js.
        const debug = core.getState("debug")
        if (debug === "true") {
            await uploadJibrilArtifacts()
        }

        const profileResult = await readProfile(jsonProfilerFile, debug === "true")

        const profile = profileResult.profile

        // Captured before the wrap below, which is a renderer concern: the
        // relay carries the profile exactly as jibril wrote it.
        const relayProfile = profile === null ? null : profile.raw

        if (profile !== null) {
            const envelopeID = await resolveProfileEnvelopeID(agentID, projectToken)
            if (envelopeID !== "") {
                // The raw on-disk Jibril profile has no control-plane envelope
                // ID; wrapping it threads the ID into every render so the
                // exact public profile selector resolves.
                profile.raw = { id: envelopeID, data: profile.raw }
            }
        }

        /** @type {AgentStopObservations} */
        const observations = {
            agentToken,
            unitStateBeforeStop,
            unitStateAfterStop,
            stopOutcome,
            forceStopped,
            stopTimeoutSeconds,
            profileResult,
            runStatus,
        }

        // A run that produced no usable profile leaves the control plane's
        // pending state unresolved, so the agent reports how it stopped. The
        // relay envelope carries the same signal, including on a clean run.
        const stopReportNeeded = profileResult.state !== "present" && agentToken !== ""
        if (stopReportNeeded || relayAgent !== null) {
            const stopped = await buildAgentStopped(observations)

            if (stopReportNeeded) {
                await reportAgentStop(agentToken, stopped)
            }

            if (relayAgent !== null) {
                await relayRunArtifact(relayAgent, relayProfile, stopped)
            }
        }

        const context = {
            ...buildRecordingContext({
                jibrilVersion: core.getState("jibrilVersion"),
                sensorBundle: core.getState("sensorBundle"),
                sensorAttestation: core.getState("sensorAttestation"),
                stopOutcome,
                forceStopped,
                stopTimeoutSeconds,
                runStatus,
            }),
            jobTotal: core.getState("jobTotal"),
        }
        await appendRuntimeReviewSummary(profile, context)
        if (profile !== null) {
            logProfileReportLink(profile)
        }
    } catch (err) {
        // Never fail the job because of the Runtime Review step.
        annotateDeliveryFailure("summary_failed", `failed to write Runtime Review summary: ${getErrorMessage(err)}`)
    }
}

/**
 * Reads and parses the JSON profile produced by Jibril, distinguishing a
 * missing file from an empty or unparsable one so the control plane can be
 * told which of them happened.
 * @param {string} jsonProfilerFile
 * @param {boolean} debug
 * @returns {Promise<ProfileResult>}
 */
async function readProfile(jsonProfilerFile, debug) {
    try {
        const stat = await statRootFile(jsonProfilerFile)
        const jsonProfile = stat.exists ? await readOptionalRootFile(jsonProfilerFile) : ""

        const result = classifyProfileContent(stat, jsonProfile)

        if (debug && jsonProfile !== "") {
            core.info(`${JSON_PROFILE_LABEL} contents:`)
            core.info(result.profile !== null ? JSON.stringify(result.profile.raw) : redactString(jsonProfile))
        }

        switch (result.state) {
            case "missing":
                annotateDeliveryFailure("profile_not_written", `${JSON_PROFILE_LABEL} path: ${jsonProfilerFile}`)
                break
            case "empty":
                annotateDeliveryFailure("profile_empty", `${JSON_PROFILE_LABEL} path: ${jsonProfilerFile}`)
                break
            case "invalid":
                annotateDeliveryFailure("profile_invalid", result.detail)
                break
        }

        return result
    } catch (error) {
        annotateDeliveryFailure("profile_unreadable", getErrorMessage(error))
        return {
            state: "invalid",
            profile: null,
            detail: getErrorMessage(error),
        }
    }
}

/**
 * @param {AgentStopObservations} observations
 * @returns {Promise<AgentStoppedRequest>}
 */
async function buildAgentStopped(observations) {
    const jobStatus = await resolveJobStatus()

    /** @type {AgentStopEvidence} */
    const evidence = {
        jobStatus: jobStatus.status,
        unitStateBeforeStop: observations.unitStateBeforeStop,
        unitStateAfterStop: observations.unitStateAfterStop,
        stopOutcome: observations.stopOutcome,
        forceStopped: observations.forceStopped,
        stopTimeoutSeconds: observations.stopTimeoutSeconds,
        profileState: observations.profileResult.state,
        runStatus: observations.runStatus,
    }

    // The evidence detail already names the profile state; only a parse
    // failure carries extra information worth forwarding.
    let parseDetail = ""
    if (observations.profileResult.state === "invalid") {
        parseDetail = observations.profileResult.detail
    }

    return buildAgentStoppedRequest(evidence, jobStatus, parseDetail)
}

/**
 * Reports to the control plane that this run's sensor stopped without leaving
 * a usable Execution Profile, authenticated as the agent itself. Best-effort: every
 * failure is logged and swallowed so the job stays green.
 * @param {string} agentToken
 * @param {AgentStoppedRequest} request
 * @returns {Promise<void>}
 */
async function reportAgentStop(agentToken, request) {
    try {
        const client = new ControlPlaneClient({
            baseURL: resolveControlPlaneBaseURL(),
            agentToken,
        })

        await client.reportAgentStopped(request)
        core.info(`control plane: reported agent stop (reason=${request.reason}, profile=${request.profileState})`)
    } catch (error) {
        core.info(`control plane: agent stop report skipped: ${getErrorMessage(error)}`)
    }
}

/**
 * The agent body the main step would have POSTed, when it ran in relay mode.
 * Its presence in state is what marks this run as one the control plane can
 * only learn about from a workflow artifact.
 * @returns {CreateAgentRequest | null}
 */
function readRelayAgent() {
    const saved = core.getState("relayAgent")
    if (saved === "") {
        return null
    }

    try {
        return JSON.parse(saved)
    } catch (error) {
        annotateDeliveryFailure("relay_agent_unreadable", getErrorMessage(error))
        return null
    }
}

/**
 * The stop signal for a relayed run whose sensor never started. There are no
 * observations to classify, and the envelope still produces a correct Runtime
 * Review: "the job crashed before Garnet recorded anything" is exactly the
 * feedback a fork contributor needs.
 * @returns {AgentStoppedRequest}
 */
function buildStartFailedStopped() {
    /** @type {AgentStoppedRequest} */
    const stopped = { reason: "start_failed", profileState: "missing" }

    const detail = core.getState("startFailureReason")
    if (detail !== "") {
        stopped.detail = detail
    }

    return stopped
}

/**
 * Hands this run to the Garnet GitHub App through a workflow artifact.
 * @param {CreateAgentRequest} agent
 * @param {unknown} profile
 * @param {AgentStoppedRequest} stopped
 * @returns {Promise<void>}
 */
async function relayRunArtifact(agent, profile, stopped) {
    const jobIndex = readProfileJobIndex(profile)
    if (jobIndex === null) {
        core.info(
            "The Execution Profile records no matrix leg index, so the relayed run carries none. On a matrix " +
                "job this means the Runtime Review cannot tell its legs apart.",
        )
    }

    const name = resolveRunArtifactName({
        job: getProfileJobName(),
        jobIndex,
        runAttempt: firstNonEmptyString(getEnv("GITHUB_RUN_ATTEMPT"), "1"),
        uniqueSuffix: randomUUID().slice(0, 8),
    })

    await uploadRunArtifact(name, buildRunArtifact({ agent, jobIndex, profile, stopped }))
}

/**
 * Resolves the job's status from the GitHub API (best-effort). The signal is
 * only used to classify missing-profile runs more accurately.
 * @returns {Promise<JobStatusResolution>}
 */
async function resolveJobStatus() {
    return resolveJobStatusFromGitHub({
        token: firstNonEmptyString(core.getState("githubToken"), getEnv("GITHUB_TOKEN")),
        repository: getEnv("GITHUB_REPOSITORY"),
        runID: getEnv("GITHUB_RUN_ID"),
        runAttempt: getEnv("GITHUB_RUN_ATTEMPT"),
        runnerName: getEnv("RUNNER_NAME"),
        jobName: getEnv("GITHUB_JOB"),
    })
}

/**
 * @param {AgentStopEvidence} evidence
 * @param {JobStatusResolution} jobStatus
 * @param {string} parseDetail
 * @returns {AgentStoppedRequest}
 */
function buildAgentStoppedRequest(evidence, jobStatus, parseDetail) {
    /** @type {AgentStoppedJibrilFields} */
    const jibril = {
        stopOutcome: evidence.stopOutcome,
        forceStopped: evidence.forceStopped,
    }

    const unitState = evidence.unitStateAfterStop
    if (unitState !== null) {
        jibril.activeState = unitState.activeState
        jibril.result = unitState.result
        jibril.execMainStatus = unitState.execMainStatus
    }

    // What the sensor said about its own capture, so a missing or partial
    // profile is explained instead of silent. The fields carry jibril's own
    // shape, and an absent eBPF block stays absent: the loader never
    // reported counters, which must not read as a clean load.
    // TODO(control-plane): /agent/stopped must accept these jibril fields
    // (sensorStatus, ebpfErrors, githubSteps, kernel); until it does they
    // are only carried by `detail`.
    const runStatus = evidence.runStatus
    if (runStatus !== null) {
        jibril.sensorStatus = runStatus.status
        jibril.kernel = runStatus.kernel
        if (runStatus.ebpf !== null) {
            jibril.ebpfErrors = runStatus.ebpf.errors
        }
        if (runStatus.githubSteps !== null) {
            jibril.githubSteps = runStatus.githubSteps
        }
    }

    /** @type {AgentStoppedRequest} */
    const request = {
        reason: classifyAgentStop(evidence),
        profileState: evidence.profileState,
        detail: joinDetails(formatAgentStopDetail(evidence), parseDetail),
        jibril,
    }

    const status = toAgentStoppedJobStatus(jobStatus.status)
    if (status !== "") {
        request.jobStatus = status
    }

    return request
}

/**
 * @param {...string} details
 * @returns {string}
 */
function joinDetails(...details) {
    return details.filter(detail => detail !== "").join("; ")
}

/**
 * @param {string} value
 * @returns {"cancelled" | "failure" | ""}
 */
function toAgentStoppedJobStatus(value) {
    if (value === "cancelled" || value === "failure") {
        return value
    }
    return ""
}

/**
 * Resolves the control-plane envelope ID for this run's profile by listing
 * the profiles recorded for the agent created in the main step. Fail-closed:
 * any missing credential, missing agent, ambiguity, or request failure
 * returns "" and the render keeps its existing linkless behavior.
 * @param {string} agentID
 * @param {string} projectToken
 * @returns {Promise<string>}
 */
async function resolveProfileEnvelopeID(agentID, projectToken) {
    if (agentID === "") {
        return ""
    }

    const baseURL = resolveControlPlaneBaseURL()
    const workflowToken = projectToken === "" ? await resolvePostWorkflowToken(baseURL) : ""
    if (projectToken === "" && workflowToken === "") {
        return ""
    }

    const runID = getEnv("GITHUB_RUN_ID")
    if (runID === "") {
        return ""
    }

    try {
        const client = new ControlPlaneClient({
            baseURL,
            projectToken,
            workflowToken,
        })

        const page = await client.agentProfiles(agentID, {
            runID,
            runAttempt: getEnv("GITHUB_RUN_ATTEMPT"),
        })

        // The main step creates one agent per job, so the agent's profile
        // list for this run must resolve to exactly one envelope; anything
        // else is ambiguous and the render stays linkless.
        const matches = page.items.filter(item => item.runID === "" || item.runID === runID)
        const match = matches.length === 1 ? matches[0] : undefined
        if (match === undefined) {
            return ""
        }

        return match.id
    } catch (error) {
        core.info(`profile envelope lookup skipped: ${getErrorMessage(error)}`)
        return ""
    }
}

/**
 * Exchanges a fresh GitHub OIDC ID token for a control-plane workflow token,
 * for the post step's profile envelope lookup. The token is never persisted
 * between steps; the post step performs its own exchange. Fail-closed: missing
 * permission or any exchange failure returns "".
 * @param {string} baseURL
 * @returns {Promise<string>}
 */
async function resolvePostWorkflowToken(baseURL) {
    try {
        const idToken = await getGitHubIDToken(resolveOIDCAudience(baseURL))
        const client = new ControlPlaneClient({ baseURL })
        const exchanged = await client.exchangeGitHubOIDCForWorkflowToken(idToken)
        if (exchanged.workflowToken !== "") {
            core.setSecret(exchanged.workflowToken)
        }
        return exchanged.workflowToken
    } catch (error) {
        core.info(`post-step OIDC exchange skipped: ${getErrorMessage(error)}`)
        return ""
    }
}

/**
 * @returns {string}
 */
function resolveControlPlaneBaseURL() {
    return firstNonEmptyString(getEnv("GARNET_API_URL"), core.getInput("api_url"), "https://api.garnet.ai")
}

/**
 * @param {LoadedProfile | null} profile
 * @param {import("./runtime-review.js").StepSummaryContext} context
 * @returns {Promise<void>}
 */
async function appendRuntimeReviewSummary(profile, context) {
    if (profile === null) {
        await appendUnrecordedSummary(
            "The job ended without a usable record of its runtime behavior. Capture is best-effort.",
        )
        return
    }

    const summaryFile = getEnv("GITHUB_STEP_SUMMARY")
    if (summaryFile === "") {
        core.warning("GITHUB_STEP_SUMMARY is not set, cannot write summary")
        return
    }

    const preview = core.getState("preview") === "true"
    const detections = core.getState("showDetections") === "true"
    const content = renderStepSummary([profile.raw], { appUrl: resolveAppBaseURL(), preview, detections, context })

    await fs.appendFile(summaryFile, `\n${content}\n`)
    core.info("Garnet Execution Summary written to job summary")
}

/**
 * Logs the public Execution Profile report link to the job log so it is reachable
 * from every run (push, schedule, forks without comment permissions), not
 * only from PR comments and the Step Summary. The exact per-profile selector
 * is preferred when the profile carries an envelope ID; otherwise the
 * run-level report link is logged. The page enforces the fail-closed
 * publication policy, so the URL resolves only for public, consented
 * profiles.
 * @param {LoadedProfile} profile
 * @returns {void}
 */
function logProfileReportLink(profile) {
    const job = summarizeProfile(profile.raw)

    let link = ""
    if (job !== null) {
        link = profilePermalink(job, resolveAppBaseURL(), "ci_log")
    }

    if (link === "") {
        link = buildReportLink({
            repository: getEnv("GITHUB_REPOSITORY"),
            run_id: getEnv("GITHUB_RUN_ID"),
            job: getEnv("GITHUB_JOB"),
        })
    }

    if (link === "") {
        return
    }

    core.info(`Garnet Execution Profile report: ${link}`)
}

/**
 * Polls until the file exists with non-empty content or the deadline
 * passes. Returns true when the file appeared.
 * @param {string} filePath
 * @param {number} deadlineMs
 * @returns {Promise<boolean>}
 */
async function waitForRootFile(filePath, deadlineMs) {
    const deadline = Date.now() + deadlineMs
    for (;;) {
        const content = await readOptionalRootFile(filePath)
        if (content !== "") {
            return true
        }
        if (Date.now() >= deadline) {
            return false
        }
        await waitForDelay(PROFILE_POLL_INTERVAL_MS)
    }
}

/**
 * Reads and logs the sensor's own account of this run: the eBPF counters
 * explain a thin profile, and a degraded steps block explains events
 * attributed to the wrong workflow step, or to none.
 * @returns {Promise<JibrilStatus | null>}
 */
async function reportJibrilRunStatus() {
    const status = parseJibrilStatus(await readOptionalRootFile(JIBRIL_RUN_STATUS_FILE))
    if (status === null) {
        core.info(`jibril run status not reported: ${JIBRIL_RUN_STATUS_FILE} is missing or unreadable`)
        return null
    }

    core.info(`jibril run status: ${formatJibrilStatusSummary(status)}`)

    const ebpf = status.ebpf
    if (ebpf === null) {
        // jibril omits the block until the loader reports counters, so its
        // absence means the eBPF layer never came up: nothing was captured.
        core.warning("jibril reported no eBPF counters for this run; the sensor captured no runtime events")
    } else {
        const ebpfErrors = formatEbpfErrors(ebpf.errors)
        if (ebpfErrors !== "") {
            core.warning(
                `jibril reported eBPF errors for this run (${ebpfErrors}); some runtime events were not captured`,
            )
            const attachFailures = formatAttachFailures(ebpf.errors.attachFailures)
            if (attachFailures !== "") {
                core.info(`jibril could not attach: ${attachFailures}`)
            }
        }
    }

    const steps = status.githubSteps
    if (steps !== null && steps.status === "degraded") {
        const parts = [
            `jibril reported degraded workflow-step attribution (source=${steps.source}, steps=${steps.count})`,
        ]
        if (steps.errors.length > 0) {
            parts.push(steps.errors.join("; "))
        }
        parts.push("events in the Runtime Review may be attributed to the wrong step")
        core.warning(parts.join("; "))
    }

    return status
}

/**
 * @param {string} label
 * @param {JibrilUnitState | null} state
 * @returns {void}
 */
function logJibrilUnitState(label, state) {
    if (state === null) {
        return
    }

    const line = `ActiveState=${state.activeState}, Result=${state.result}, ExecMainStatus=${state.execMainStatus}`
    core.info(`${label}: ${line}`)
}

/**
 * Resolves how long the post step waits for `systemctl stop` to complete.
 * @returns {Promise<number>}
 */
async function resolvePostStopTimeoutSeconds() {
    const fromSettings = resolveStopTimeoutFromSettings({
        envOverride: getEnv(STOP_TIMEOUT_ENV),
        savedState: core.getState("stopTimeoutSeconds"),
    })
    if (fromSettings !== null) {
        return fromSettings
    }

    // Only runs whose saved state predates `stopTimeoutSeconds` pay for this
    // extra `systemctl` round-trip.
    return resolveStopTimeoutFromUnit(await readUnitStopTimeoutSeconds())
}

/**
 * @returns {Promise<void>}
 */
async function forceStopJibril() {
    core.warning("force stopping jibril: the shutdown flush did not finish within the configured bound")
    await exec.exec("sudo", ["systemctl", "kill", "--signal=SIGKILL", "jibril.service"], {
        ignoreReturnCode: true,
    })
    await exec.exec("sudo", ["timeout", "30s", "systemctl", "stop", "jibril.service"], {
        ignoreReturnCode: true,
    })
}

/**
 * @returns {Promise<number | null>}
 */
async function readUnitStopTimeoutSeconds() {
    try {
        const result = await exec.getExecOutput(
            "sudo",
            ["systemctl", "show", "jibril.service", "-p", "TimeoutStopUSec", "--value"],
            {
                silent: true,
                ignoreReturnCode: true,
            },
        )
        if (result.exitCode !== 0) {
            return null
        }

        return parseSystemdTimespanSeconds(result.stdout.trim())
    } catch (error) {
        core.info(`could not read jibril unit stop timeout: ${getErrorMessage(error)}`)
        return null
    }
}

/**
 * @param {string} value
 * @param {number} def
 * @returns {number}
 */
function parsePositiveInteger(value, def) {
    const parsedValue = Number.parseInt(value, 10)
    if (Number.isSafeInteger(parsedValue) && parsedValue > 0) {
        return parsedValue
    }
    return def
}

/**
 * @param {string} filePath
 * @returns {Promise<RootFileStat>}
 */
async function statRootFile(filePath) {
    const result = await exec.getExecOutput("sudo", ["stat", "-c", "%s", filePath], {
        silent: true,
        ignoreReturnCode: true,
    })
    if (result.exitCode !== 0) {
        return { exists: false, size: 0 }
    }

    const size = Number.parseInt(result.stdout.trim(), 10)
    return { exists: true, size: Number.isSafeInteger(size) && size > 0 ? size : 0 }
}

/**
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function readOptionalRootFile(filePath) {
    if (filePath === "") {
        return ""
    }

    try {
        return await readRootFileContent(filePath)
    } catch {
        return ""
    }
}

/**
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function readRootFileContent(filePath) {
    const result = await exec.getExecOutput("sudo", ["cat", filePath], {
        silent: true,
        ignoreReturnCode: true,
    })
    if (result.exitCode !== 0) {
        return ""
    }

    return result.stdout.trim()
}

run()
