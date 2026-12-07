// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = "technique/example-based";

export const drivingAdapterUnitTests = {
  tags: ["scope/driving-adapter", "boundary/unit", "type/contract", examples],
};

export const drivenAdapterUnitTests = {
  tags: ["scope/driven-adapter", "boundary/unit", "type/contract", examples],
};

export const functionalDetailTests = {
  tags: ["scope/detail", "boundary/unit", "type/functional", examples],
};
