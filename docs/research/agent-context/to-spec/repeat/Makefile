.PHONY: repeat verify
repeat:
	PYTHONDONTWRITEBYTECODE=1 python3 run.py
verify:
	cd .. && sha256sum -c repeat/preregistered.sha256
	PYTHONDONTWRITEBYTECODE=1 python3 verify.py
.PHONY: judge
judge:
	PYTHONDONTWRITEBYTECODE=1 python3 judge.py
