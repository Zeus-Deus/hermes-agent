"""Quiet suggestions from a profile's approved public feeds.

``sites`` finds feeds on request. ``feeds`` owns public reads, ``routing`` the saved
model choice, ``review`` the tool-free decision, ``store`` profile-local state and
``service`` the life of a single suggestion.
"""

from cron.discovery.service import check, current, dismiss

__all__ = ["check", "current", "dismiss"]
