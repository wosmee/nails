"""Entrypoint for the separate master-application review bot."""

from app.review_bots import run_master_bot


if __name__ == "__main__":
    run_master_bot()
