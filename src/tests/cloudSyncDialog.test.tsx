import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudSyncDialog } from '@/components/CloudSyncDialog';

const cloud=vi.hoisted(()=>({
  recover:vi.fn(), retry:vi.fn(), download:vi.fn(),
  status:{phase:'error',error:'This event changed on another device.',conflicts:[{eventId:'event-a',name:'Friday Padel',message:'Your local draft is kept.',deleted:false}]},
}));
vi.mock('@/store/cloudSync',()=>({
  useCloudSyncStatus:()=>cloud.status,
  resolveCloudSyncConflict:cloud.recover,
  retryCloudSync:cloud.retry,
  getCloudSyncDraft:()=>({id:'event-a',name:'Local draft'}),
}));
vi.mock('@/utils/exportImport',()=>({downloadJsonFile:cloud.download,toExportJson:()=>'{"local":"recovery"}'}));

describe('cloud sync conflict controls',()=>{
  beforeEach(()=>{vi.clearAllMocks();cloud.recover.mockResolvedValue('recovery-a');cloud.retry.mockResolvedValue({ok:false,error:'Still offline'});});

  it('lets an operator download the draft and explicitly keep a copy before loading cloud',async()=>{
    render(<CloudSyncDialog onClose={vi.fn()}/>);
    expect(screen.getByRole('heading',{name:'Friday Padel'})).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',{name:'Download local draft'}));
    expect(cloud.download).toHaveBeenCalledWith('padel-local-recovery.json','{"local":"recovery"}');
    expect(cloud.recover).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'Keep local copy and load cloud'}));
    await waitFor(()=>expect(cloud.recover).toHaveBeenCalledWith('event-a'));
    expect(await screen.findByText(/separate recovery copy in Archived events/)).toBeInTheDocument();
  });

  it('leaves draft controls available if recovery cannot read the cloud',async()=>{
    cloud.recover.mockRejectedValue(new Error('Offline. Your draft is kept.'));
    render(<CloudSyncDialog onClose={vi.fn()}/>);
    fireEvent.click(screen.getByRole('button',{name:'Keep local copy and load cloud'}));
    expect(await screen.findByText('Offline. Your draft is kept.')).toBeInTheDocument();
    expect(screen.getByRole('button',{name:'Download local draft'})).toBeEnabled();
    fireEvent.click(screen.getByRole('button',{name:'Retry sync'}));
    expect(await screen.findByText('Still offline')).toBeInTheDocument();
  });
});
