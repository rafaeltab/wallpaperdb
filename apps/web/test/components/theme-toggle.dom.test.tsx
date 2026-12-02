import { themeProviderDependencies } from '#src/components/theme-provider.js';
import { themeToggleDependencies } from '#src/components/theme-toggle.js';
import {cleanup,render,screen} from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import {afterEach,expect,it} from 'vitest';

afterEach(()=>{cleanup();localStorage.removeItem('theme-toggle-test');});
it('sets and persists each selected appearance through the real toggle',async()=>{
 const user=userEvent.setup();
 render(<themeProviderDependencies.ThemeProvider storageKey="theme-toggle-test"><themeToggleDependencies.ThemeToggle /></themeProviderDependencies.ThemeProvider>);
 await user.click(screen.getByRole('radio',{name:'Dark mode'}));
 expect(localStorage.getItem('theme-toggle-test')).toBe('dark');
 expect(document.documentElement).toHaveClass('dark');
 await user.click(screen.getByRole('radio',{name:'Light mode'}));
 expect(localStorage.getItem('theme-toggle-test')).toBe('light');
 expect(document.documentElement).toHaveClass('light');
});

it('falls back to the configured appearance for an invalid saved preference',()=>{
 localStorage.setItem('theme-toggle-test','unsupported');
 render(<themeProviderDependencies.ThemeProvider storageKey="theme-toggle-test" defaultTheme="dark"><themeToggleDependencies.ThemeToggle /></themeProviderDependencies.ThemeProvider>);
 expect(document.documentElement).toHaveClass('dark');
 expect(screen.getByRole('radio',{name:'Dark mode'})).toHaveAttribute('aria-checked','true');
});
