// Static mutants that make this module throw when it is imported (RangeError from Intl),
// plus one ({}) that imports fine but formats differently.
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function formatDollars(amount: number): string {
  return dollars.format(amount);
}
