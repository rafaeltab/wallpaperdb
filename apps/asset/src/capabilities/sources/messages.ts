// User-facing text of the Sources capability. Mutation testing does not mutate this file.
export const notSingleText = (name: string) => `${name} must be a single text value`;
export const notSupported = (name: string) => `${name} is not supported`;
export const notPositiveInteger = (name: string) => `${name} must be a positive integer`;
export const notColor = (name: string) => `${name} must be #rrggbb or rgb(r,g,b)`;
export const conflictingAliases = (short: string, long: string) => `Use either ${short} or ${long}`;
export const unknownSelector = (name: string) => `${name} is not a Rendition selector`;
export const repeatedSelector = (name: string) => `${name} is repeated`;
export const paddingRequiresContain = 'padding requires fit=contain';
export const invalidMaterialization = (type: string, position: number, reason: string) =>
  `${type} materialization rendition ${position}: ${reason}`;
export const duplicateMaterialization = (type: string, position: number, first: number) =>
  `${type} materialization rendition ${position} repeats rendition ${first}`;
export const exceedsProcessingLimits = 'exceeds the Rendition processing limits';
