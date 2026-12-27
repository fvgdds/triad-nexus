'use strict';
const FORMAT=1;
function replay(events) {
  let phase='empty',test='wait',peer='wait',paused=false,linked=true;
  for(const name of events){
    if(name==='lost' || name==='rejoin'){
      linked=name==='rejoin';
      continue;
    }
    if(name==='draft' || name==='undo'){
      phase=name==='draft'?'working':'empty';
      test=peer='wait';
      paused=false;
      continue;
    }
    if(phase!=='working' && phase!=='checking' && phase!=='failed')continue;
    if(name==='cancel'){
      phase='stopped';
      paused=false;
      continue;
    }
    if(name==='pause' || name==='resume'){
      paused=name==='pause';
      continue;
    }
    if(!linked)continue;
    if(phase==='working'){
      switch(name){
        case 'test+':
          if(test!=='bad')test='ok';
          break;
        case 'test-':
          test='bad';
          break;
        case 'peer+':
          if(peer!=='bad')peer='ok';
          break;
        case 'peer-':
          peer='bad';
          break;
        case 'retest':
          if(!paused)test='wait';
          break;
        case 'recheck':
          if(!paused)peer='wait';
          break;
        case 'merge':
          if(!paused && test==='ok' && peer==='ok')phase='checking';
          break;
      }
    }else if(phase==='checking'){
      if(name==='disk+'){
        phase='verified';
        paused=false;
      }else if(name==='disk-'){
        phase='failed';
      }
    }else if(name==='retry' && !paused){
      phase='checking';
    }
  }
  return [phase,test,peer,paused,linked];
}
module.exports={FORMAT,replay};