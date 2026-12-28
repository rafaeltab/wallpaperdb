// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = 'technique/example-based';

export const functionalDetailTests = {
  tags: ['scope/detail', 'boundary/unit', 'type/functional', examples],
};

// A shared package's exported interface over real sockets.
export const packageInterfaceIntegrationTests = {
  tags: ['scope/package-interface', 'boundary/integration', 'type/functional', examples],
};

// Real Docker containers and networks participate in these tests.
export const drivenAdapterIntegrationTests = {
  tags: ['scope/driven-adapter', 'boundary/integration', 'type/contract', examples],
};
