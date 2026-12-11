import { runCapture } from './capture.js';

process.exitCode = await runCapture(process.env, (line) => console.log(line));
