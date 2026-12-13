const ranks = [5, 10, 20] as const;

interface ResultRef { chunkId: string; pageNumbers: number[] }

export function compareRankedResults(first: ResultRef[], second: ResultRef[], k: number) {
  const pages = (results: ResultRef[]) => [...new Set(results.flatMap(result => result.pageNumbers))].sort((a, b) => a - b);
  const left = first.slice(0, k);
  const right = second.slice(0, k);
  const leftIds = new Set(left.map(hit => hit.chunkId));
  const rightIds = new Set(right.map(hit => hit.chunkId));
  return {
    k, firstCount: leftIds.size, secondCount: rightIds.size,
    overlap: [...leftIds].filter(id => rightIds.has(id)).length,
    firstOnlyIds: [...leftIds].filter(id => !rightIds.has(id)),
    secondOnlyIds: [...rightIds].filter(id => !leftIds.has(id)),
    firstPages: pages(left), secondPages: pages(right),
  };
}

export function compareIndependentRanks(keyword: ResultRef[], vector: ResultRef[]) {
  return ranks.map(k => {
    const comparison = compareRankedResults(keyword, vector, k);
    return { k, keywordCount: comparison.firstCount, vectorCount: comparison.secondCount,
      overlap: comparison.overlap, keywordOnlyIds: comparison.firstOnlyIds, vectorOnlyIds: comparison.secondOnlyIds,
      keywordPages: comparison.firstPages, vectorPages: comparison.secondPages };
  });
}
