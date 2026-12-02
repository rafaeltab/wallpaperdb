import type { HealthResponse, HealthStatus, ReadyResponse, LiveResponse } from "./types.js";

const healthStatusCodes = new Map<HealthStatus, number>([
  ["healthy", 200],
  ["degraded", 200],
  ["unhealthy", 503],
  ["error", 503],
  ["shutting_down", 503],
]);

/** Determines the HTTP status code for a health response. */
export function getHealthStatusCode(response: HealthResponse): number {
  return healthStatusCodes.get(response.status) ?? 500;
}

/**
 * Determines the HTTP status code for a ready response.
 */
export function getReadyStatusCode(response: ReadyResponse): number {
  return response.ready ? 200 : 503;
}

/**
 * Determines the HTTP status code for a live response.
 */
export function getLiveStatusCode(response: LiveResponse): number {
  return response.alive ? 200 : 503;
}

/**
 * Creates a minimal health response for simple /health endpoints.
 */
export function createSimpleHealthResponse(healthy: boolean): {
  status: "healthy" | "unhealthy";
  timestamp: string;
} {
  return {
    status: healthy ? "healthy" : "unhealthy",
    timestamp: new Date().toISOString(),
  };
}
