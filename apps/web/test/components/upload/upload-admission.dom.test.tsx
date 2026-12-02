import { uploadAdmissionDependencies } from '#src/components/upload/upload-admission.js';
import { clerkDependencies } from '#src/dependencies/clerk.js';
import { authTokenDependencies } from '#src/lib/auth/token-provider.js';
import { replaceDependencies } from '../../replace-dependencies.js';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';

replaceDependencies(clerkDependencies, {useAuth:()=>({userId:'creator',isSignedIn:true})});
replaceDependencies(authTokenDependencies, {getAuthToken:async()=> 'owner-token'});
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('refreshes the effective policy, displays its limit and allows an image above the old default',async()=>{
 let limit=10*1024*1024;const selected=vi.fn();
 vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify({policy:{admission:{maxBytes:limit,maxPixels:100000000,maxAxis:20000}}}),{headers:{'Content-Type':'application/json'}})));
 const queryClient=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const upload = <QueryClientProvider client={queryClient}><uploadAdmissionDependencies.WallpaperUploadSelection onFilesSelected={selected}/></QueryClientProvider>;
 const view = render(upload);
 await screen.findByText(/Up to 10 MiB/);
 expect(screen.queryByRole('button', { name: 'Refresh upload policy' })).not.toBeInTheDocument();
 const file=new File(['image'],'large.jpg',{type:'image/jpeg'});Object.defineProperty(file,'size',{value:60*1024*1024});
 fireEvent.change(screen.getByTestId('file-input'),{target:{files:[file]}});
 expect(selected).not.toHaveBeenCalled();expect(screen.getByRole('alert')).toHaveTextContent('Images must be 10 MiB or smaller.');
 limit=100*1024*1024;
 view.unmount();
 render(upload);
 await screen.findByText(/Up to 100 MiB/);await waitFor(()=>expect(screen.getByTestId('file-input')).not.toBeDisabled());
 fireEvent.change(screen.getByTestId('file-input'),{target:{files:[file]}});
 expect(selected).toHaveBeenCalledWith([file]);
});
