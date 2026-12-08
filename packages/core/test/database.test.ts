import { describe, it, expect } from "vitest";
import { createPool, checkPoolHealth } from "../src/connections/database.js";
import type { DatabaseConfig } from "../src/connections/types.js";
import { functionalDetailTests } from "./helpers/tags.js";

describe("Database Utilities", functionalDetailTests, () => {
  describe("createPool", () => {
    it("should create a pool with default options", async () => {
      const config: DatabaseConfig = {
        databaseUrl: "postgresql://test:test@localhost:5432/test",
      };

      const pool = createPool(config);

      expect(pool).toBeDefined();
      // Pool is created but not connected - that's expected
      await pool.end(); // Clean up
    });

    it("should accept custom pool options", async () => {
      const config: DatabaseConfig = {
        databaseUrl: "postgresql://test:test@localhost:5432/test",
      };

      const pool = createPool(config, {
        max: 5,
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis: 1000,
      });

      expect(pool).toBeDefined();
      await pool.end(); // Clean up
    });
  });

  describe("checkPoolHealth", () => {
    // classification/uncertain: detail/unit — attempts a real TCP connect to an unused localhost port; does that socket attempt make this driven-adapter/integration?
    it("should return false when pool cannot connect", async () => {
      const config: DatabaseConfig = {
        databaseUrl: "postgresql://test:test@localhost:59999/nonexistent",
      };

      const pool = createPool(config, {
        connectionTimeoutMillis: 100, // Fast timeout for test
      });

      const healthy = await checkPoolHealth(pool);

      expect(healthy).toBe(false);
      await pool.end();
    });
  });
});
