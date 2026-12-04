.PHONY: verify run judge
verify:
	sed "s/  runner.py$$/  runner.frozen.py/" preregistration.sha256 | sha256sum -c
	python3 verify.py
run:
	PYTHONDONTWRITEBYTECODE=1 python3 runner.py
judge:
	PYTHONDONTWRITEBYTECODE=1 python3 judge.py
