import { connect } from "nats";

/** Counts the analysis inputs that Asset has ever published. */
export async function withAnalysisInputs<A>(
  use: (count: () => Promise<number>) => Promise<A>,
) {
  const connection = await connect({
    servers: `localhost:${process.env.NATS_HOST_PORT ?? "4222"}`,
  });
  try {
    const manager = await connection.jetstreamManager();
    const subject = "asset.analysis-input.accepted";
    return await use(async () => {
      const { state } = await manager.streams.info("ASSET", {
        subjects_filter: subject,
      });
      return state.subjects?.[subject] ?? 0;
    });
  } finally {
    await connection.close();
  }
}
