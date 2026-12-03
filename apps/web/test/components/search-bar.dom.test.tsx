import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SearchBar } from '@/components/search-bar';

describe('SearchBar', () => {
  it('focuses search for Ctrl+K and Meta+K while leaving plain K alone', async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Outside search</button>
        <SearchBar />
      </>
    );
    const outside = screen.getByRole('button', { name: 'Outside search' });
    const search = screen.getByRole('searchbox');
    await user.click(outside);
    await user.keyboard('k');
    expect(outside).toHaveFocus();
    await user.keyboard('{Control>}k{/Control}');
    expect(search).toHaveFocus();
    await user.click(outside);
    await user.keyboard('{Meta>}k{/Meta}');
    expect(search).toHaveFocus();
  });

  it('renders a filter toggle button when requested', async () => {
    const user = userEvent.setup();
    const onToggleFilters = vi.fn();

    render(
      <SearchBar
        showFilterToggle={true}
        isFilterPanelOpen={false}
        onToggleFilters={onToggleFilters}
      />
    );

    await user.click(screen.getByRole('button', { name: /toggle filters/i }));

    expect(onToggleFilters).toHaveBeenCalledTimes(1);
  });

  it('does not render the filter toggle away from the browse page', () => {
    render(<SearchBar />);

    expect(screen.queryByRole('button', { name: /toggle filters/i })).not.toBeInTheDocument();
  });
});
