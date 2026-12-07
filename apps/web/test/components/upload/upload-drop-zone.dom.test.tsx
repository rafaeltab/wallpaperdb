import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UploadDropZone } from '@/components/upload/upload-drop-zone';
import { componentTests } from '../../helpers/tags';

function createMockFile(name = 'test.jpg', type = 'image/jpeg'): File {
  return new File(['test'], name, { type });
}

function createDataTransfer(files: File[]): DataTransfer {
  const dataTransfer = new DataTransfer();
  for (const file of files) {
    dataTransfer.items.add(file);
  }
  return dataTransfer;
}

describe('UploadDropZone', componentTests, () => {
  it('renders drop zone UI', () => {
    render(<UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={vi.fn()} />);

    expect(screen.getByText(/click to upload/i)).toBeInTheDocument();
    expect(screen.getByText(/drag and drop/i)).toBeInTheDocument();
    expect(screen.getByText(/Still JPEG, PNG, and WebP images/)).toHaveTextContent('50 MiB');
    expect(screen.getByTestId('file-input')).toHaveAttribute(
      'accept',
      'image/jpeg,image/png,image/webp'
    );
  });

  it('calls onFilesSelected when files selected via input', async () => {
    const onFilesSelected = vi.fn();
    render(<UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={onFilesSelected} />);

    const input = screen.getByTestId('file-input');
    const files = [createMockFile('a.jpg'), createMockFile('b.jpg')];

    fireEvent.change(input, { target: { files } });

    await waitFor(() => {
      expect(onFilesSelected).toHaveBeenCalledTimes(1);
      expect(onFilesSelected).toHaveBeenCalledWith(expect.arrayContaining([expect.any(File)]));
    });
  });

  it.each([
    ['JPEG', 'a.jpg', 'image/jpeg'],
    ['PNG', 'b.png', 'image/png'],
    ['WebP', 'c.webp', 'image/webp'],
  ])('accepts a %s image through the picker', (_format, name, type) => {
    const onFilesSelected = vi.fn();
    const file = createMockFile(name, type);
    render(<UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={onFilesSelected} />);

    fireEvent.change(screen.getByTestId('file-input'), { target: { files: [file] } });

    expect(onFilesSelected).toHaveBeenCalledWith([file]);
  });

  it('rejects unsupported picker files with a visible reason', () => {
    const onFilesSelected = vi.fn();
    render(<UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={onFilesSelected} />);

    fireEvent.change(screen.getByTestId('file-input'), {
      target: { files: [createMockFile('movie.mp4', 'video/mp4')] },
    });

    expect(onFilesSelected).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Only JPEG, PNG, and WebP images are supported'
    );
  });

  it.each(['picker', 'drop'])('explains a full queue when selecting through the %s', (method) => {
    const onFilesSelected = vi.fn();
    render(
      <UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={onFilesSelected} maxFiles={0} />
    );
    const files = [createMockFile()];
    if (method === 'picker') {
      fireEvent.change(screen.getByTestId('file-input'), { target: { files } });
    } else {
      fireEvent.drop(screen.getByTestId('drop-zone'), { dataTransfer: createDataTransfer(files) });
    }
    expect(onFilesSelected).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The upload queue is full. Clear files before adding more.'
    );
  });

  it('queues supported dropped files and rejects unsupported ones', () => {
    const onFilesSelected = vi.fn();
    const image = createMockFile('a.png', 'image/png');
    render(<UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={onFilesSelected} />);

    fireEvent.drop(screen.getByTestId('drop-zone'), {
      dataTransfer: createDataTransfer([createMockFile('notes.txt', 'text/plain'), image]),
    });

    expect(onFilesSelected).toHaveBeenCalledWith([image]);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Only JPEG, PNG, and WebP images are supported'
    );
  });

  it('rejects images larger than 50 MiB before queuing', () => {
    const onFilesSelected = vi.fn();
    const image = createMockFile();
    Object.defineProperty(image, 'size', { value: 50 * 1024 * 1024 + 1 });
    render(<UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={onFilesSelected} />);

    fireEvent.change(screen.getByTestId('file-input'), { target: { files: [image] } });

    expect(onFilesSelected).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Images must be 50 MiB or smaller');
  });

  it('calls onFilesSelected when files dropped', async () => {
    const onFilesSelected = vi.fn();
    render(<UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={onFilesSelected} />);

    const dropZone = screen.getByTestId('drop-zone');
    const files = [createMockFile('a.jpg')];
    const dataTransfer = createDataTransfer(files);

    fireEvent.drop(dropZone, { dataTransfer });

    await waitFor(() => {
      expect(onFilesSelected).toHaveBeenCalledTimes(1);
    });
  });

  it('respects maxFiles limit', async () => {
    const onFilesSelected = vi.fn();
    render(
      <UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={onFilesSelected} maxFiles={2} />
    );

    const input = screen.getByTestId('file-input');
    const files = [createMockFile('a.jpg'), createMockFile('b.jpg'), createMockFile('c.jpg')];

    fireEvent.change(input, { target: { files } });

    await waitFor(() => {
      expect(onFilesSelected).toHaveBeenCalledWith(
        expect.arrayContaining([expect.any(File), expect.any(File)])
      );
      // Should only have 2 files due to limit
      const calledFiles = onFilesSelected.mock.calls[0][0];
      expect(calledFiles.length).toBe(2);
    });
  });

  it('shows drag-active state during drag-over', () => {
    render(<UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={vi.fn()} />);

    const dropZone = screen.getByTestId('drop-zone');

    fireEvent.dragOver(dropZone);
    expect(dropZone).toHaveClass('border-primary');

    fireEvent.dragLeave(dropZone);
    expect(dropZone).not.toHaveClass('border-primary');
  });

  it('can be disabled', () => {
    render(<UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={vi.fn()} disabled />);

    const dropZone = screen.getByTestId('drop-zone');
    const input = screen.getByTestId('file-input');

    expect(dropZone).toHaveClass('pointer-events-none');
    expect(input).toBeDisabled();
  });

  it('accepts multiple files by default', () => {
    render(<UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={vi.fn()} />);

    const input = screen.getByTestId('file-input');
    expect(input).toHaveAttribute('multiple');
  });

  it('shows custom label when provided', () => {
    render(
      <UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={vi.fn()} label="Upload images" />
    );

    expect(screen.getByText('Upload images')).toBeInTheDocument();
  });

  it('shows file type restrictions', () => {
    render(<UploadDropZone maxBytes={50 * 1024 * 1024} onFilesSelected={vi.fn()} />);

    const input = screen.getByTestId('file-input');
    expect(input).toHaveAttribute('accept', 'image/jpeg,image/png,image/webp');
  });
});
