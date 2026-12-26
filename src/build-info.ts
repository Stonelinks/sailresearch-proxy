// The commit hash comes from the GIT_COMMIT env var, which the Docker runtime
// stage sets from its build arg; local runs fall back to "dev".
export const GIT_COMMIT = process.env.GIT_COMMIT ?? "dev";
