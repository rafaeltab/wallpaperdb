# Read first Default Sources from Asset

Color Extractor measures the first Default Source of each Wallpaper Asset. Asset announces that Source once, and Color Extractor reads its bytes from Asset over HTTP with its own service credential.

Source bytes are too large for an event, and only Asset can decide whether they may still be read. A storage location in the event would let Color Extractor bypass Asset deletion and private storage. A copy of the bytes would keep them after their owner removed them.

This couples analysis to Asset at read time. While Asset is unavailable, analysis fails after a deadline and finite retries. Uploads through Ingestor continue. When Asset says the bytes are gone, the failure is final, because no later Source may replace them.

Color Extractor records measurements in its own PostgreSQL database before it publishes them. A replay therefore needs no bytes, but it still asks Asset whether the Asset was deleted. The first record of a Source and algorithm revision is final until its Asset is deleted.
