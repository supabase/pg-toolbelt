const INPUT_LABEL = /^<input:(\d+)>$/;

export const compareFilePaths = (left: string, right: string): number => {
  const leftIndex = INPUT_LABEL.exec(left)?.[1];
  const rightIndex = INPUT_LABEL.exec(right)?.[1];
  if (leftIndex !== undefined && rightIndex !== undefined) {
    return Number(leftIndex) - Number(rightIndex);
  }
  return left.localeCompare(right);
};
