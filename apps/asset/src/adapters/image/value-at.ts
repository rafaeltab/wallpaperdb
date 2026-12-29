/** Reads a number at an index that the caller keeps in range. */
export const valueAt = (values: ArrayLike<number>, index: number): number => values[index] ?? 0;

/** The same for the arrays of the inner loops. Sharing one reader between array types makes a crop
 * take more than twice as long. */
export const floatAt = (values: Float64Array, index: number): number => values[index] ?? 0;
