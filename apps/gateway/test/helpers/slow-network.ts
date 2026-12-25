import Fastify from 'fastify';

/** Holds an owner's backfill answers back after the owner produced them. */
export async function slowNetwork(owner: string) {
  const network = Fastify();
  let deliver = () => {};
  const delivered = new Promise<void>((resolve) => {
    deliver = resolve;
  });
  let answers = 0;
  const late: string[] = [];
  network.post('/internal/backfill/:collection', async (request, reply) => {
    const answer = await fetch(`${owner}${request.url}`, {
      method: 'POST',
      headers: {
        authorization: request.headers.authorization ?? '',
        'content-type': 'application/json',
      },
      body: JSON.stringify(request.body),
    });
    const body = await answer.text();
    if (answers++ === 0) reply.raw.once('finish', () => late.push(body));
    await delivered;
    return reply.code(answer.status).type('application/json').send(body);
  });
  const origin = await network.listen({ port: 0, host: '127.0.0.1' });
  return {
    origin,
    deliver,
    answers: () => answers,
    /** The first answer, once the reader has received it in full. */
    late: () => late[0],
    close: () => network.close(),
  };
}
