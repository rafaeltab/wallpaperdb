# Read first Default Sources from Asset

Color Extractor measures the first Default Source of each Wallpaper Asset. Asset announces that Source once, and Color Extractor reads its bytes from Asset over HTTP with its own service credential.

Source bytes are too large for an event, and only Asset can decide whether they may still be read. A storage location in the event would let Color Extractor bypass Asset deletion and private storage. A copy of the bytes would keep them after their owner removed them.

This couples analysis to Asset at read time. A request has a deadline, and a read never extends how long Asset keeps the bytes. When Asset is unavailable, the event is retried a finite number of times and then quarantined with an operator notification. Uploads through Ingestor continue. When Asset says the bytes are gone, the event is quarantined at once, because no later Source may replace them. When Asset says the Asset is deleted, the work ends without an alarm.

Color Extractor records measurements in its own PostgreSQL database before it publishes them. A replay therefore needs neither Asset nor the bytes. The first record of a Source and algorithm revision is final.
