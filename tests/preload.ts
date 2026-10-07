for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "HERMES_TOKEN"]) {
  delete process.env[name];
}
