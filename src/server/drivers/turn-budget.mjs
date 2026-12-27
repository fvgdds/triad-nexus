// Blind authors return executable source and a separate reference model.
// Ordinary read-only reviews keep their short limit on both transports.
export function turnBudget({readOnly,artworkTurn=false,solverDraft=false}){
  if(!readOnly)return 600_000;
  if(artworkTurn)return 360_000;
  return solverDraft ? 300_000 : 180_000;
}
