import { colorUtilityFields } from '../../capabilities/catalogue/index.js';
import { outputsMapping } from './rendition-filter.js';

/**
 * OpenSearch index mappings for the Gateway service
 */

const addedProperties = {
  wpVer: { type: 'long' },
  colorVer: { type: 'long' },
  asset: {
    properties: {
      assetId: { type: 'keyword' },
      deliverable: { type: 'boolean' },
      revision: { type: 'long' },
      snapshot: { type: 'object', enabled: false },
      outputs: outputsMapping,
    },
  },
  deleted: { type: 'boolean' },
  deletedAt: { type: 'date' },
};

export const wallpapersIndexMapping = {
  addable: addedProperties,
  settings: { 'index.mapping.total_fields.limit': 10100 },
  source: { excludes: ['utilities'] },
  properties: {
    wallpaperId: { type: 'keyword' },
    userId: { type: 'keyword' },

    utilities: {
      type: 'object',
      dynamic: 'strict',
      properties: Object.fromEntries(
        colorUtilityFields.map((key) => [key, { type: 'float', index: true, doc_values: true }])
      ),
    },
    colorReady: { type: 'keyword' },
    colorSnapshot: { type: 'object', enabled: false },
    colorOrder: { type: 'keyword', index: false },

    ...addedProperties,

    // Timestamps
    uploadedAt: { type: 'date' },
    updatedAt: { type: 'date' },
  },
};

export const profilesIndexMapping = {
  properties: {
    id: { type: 'keyword' },
    displayName: { type: 'text' },
    handle: { type: 'keyword' },
    claimGeneration: { type: 'long' },
    aliases: {
      type: 'nested',
      properties: {
        handle: { type: 'keyword' },
        claimGeneration: { type: 'long' },
        createdAt: { type: 'date' },
        expiresAt: { type: 'date' },
      },
    },
    biographyMarkdown: { type: 'text', index: false },
    pictureAssetId: { type: 'keyword' },
    version: { type: 'long' },
    createdAt: { type: 'date' },
    updatedAt: { type: 'date' },
    deletedAt: { type: 'date' },
  },
};

export const assetCapabilitiesIndexMapping = {
  properties: {
    assetId: { type: 'keyword' },
    wallpaperId: { type: 'keyword' },
    terminal: { type: 'boolean' },
    revision: { type: 'long' },
    deletedAt: { type: 'date' },
    announcedAt: { type: 'date' },
    snapshot: { type: 'object', enabled: false },
  },
};

export const assetColorsIndexMapping = {
  properties: {
    assetId: { type: 'keyword' },
    sourceId: { type: 'keyword' },
    wallpaperId: { type: 'keyword' },
    measured: { type: 'object', enabled: false },
  },
};
