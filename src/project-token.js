import * as core from "@actions/core"

/** @returns {string} */
export function takeProjectTokenInput() {
    const token = core.getInput("api_token")
    delete process.env.INPUT_API_TOKEN
    delete process.env.GARNET_API_TOKEN
    if (token !== "") core.setSecret(token)
    return token
}
