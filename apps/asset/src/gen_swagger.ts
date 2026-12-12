import { writeFile } from 'node:fs/promises';
import { openApiDocument } from './openapi-document.js';

await writeFile('swagger.json', JSON.stringify(await openApiDocument(), null, 2));
