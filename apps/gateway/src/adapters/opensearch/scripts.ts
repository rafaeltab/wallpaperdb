import type { Profile } from '../../capabilities/catalogue/index.js';
import type { ProfileTombstone } from './documents.js';

export function profileUpdate(document: Profile | ProfileTombstone) {
  return {
    scripted_upsert: true,
    script: {
      lang: 'painless',
      source: `
        if (ctx.op == 'create' || params.document.version > ctx._source.version) {
          ctx._source = params.document;
        } else { ctx.op = 'none'; }
      `,
      params: { document },
    },
    upsert: document,
  };
}
