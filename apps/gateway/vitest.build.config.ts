import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { gatewayConfig } from './vitest.config.js';

export default defineNativeConfig(gatewayConfig(true));
