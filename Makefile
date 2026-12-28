# Mounts pCloud Photos/ at ./Photos for the scripts in tools/. This does not
# build the app (see README.md for that).
#
# Needs rclone with a pCloud remote named "pcloud" (rclone config), and macFUSE
# or another FUSE implementation.
#
# Folder listings are cached for --dir-cache-time, so changes made in the app
# can take that long to show up here. Run `make remount` before using a tool
# that moves or replaces files.

REMOTE      := pcloud:Photos
MOUNTPOINT  := $(CURDIR)/Photos
VOLNAME     := Photos

RCLONE_OPTS := \
	--vfs-cache-mode full \
	--vfs-cache-max-size 20G \
	--vfs-cache-max-age 24h \
	--dir-cache-time 5m \
	--poll-interval 15s \
	--vfs-read-chunk-size 32M \
	--vfs-read-chunk-size-limit 512M \
	--buffer-size 32M \
	--attr-timeout 1h \
	--transfers 8 \
	--checkers 8 \
	--no-modtime \
	--volname $(VOLNAME)

.PHONY: mount unmount remount status help

help:
	@echo "Targets:"
	@echo "  make mount    - mount $(REMOTE) at $(MOUNTPOINT) (as a daemon)"
	@echo "  make unmount  - unmount $(MOUNTPOINT)"
	@echo "  make remount  - unmount then mount"
	@echo "  make status   - show whether $(MOUNTPOINT) is currently mounted"

mount:
	@if mount | grep -q " $(MOUNTPOINT) "; then \
		echo "$(MOUNTPOINT) is already mounted"; \
	else \
		mkdir -p $(MOUNTPOINT); \
		rclone mount $(REMOTE) $(MOUNTPOINT) $(RCLONE_OPTS) --daemon; \
	fi

unmount:
	@if mount | grep -q " $(MOUNTPOINT) "; then \
		umount $(MOUNTPOINT) || diskutil unmount force $(MOUNTPOINT); \
	else \
		echo "$(MOUNTPOINT) is not mounted"; \
	fi

remount: unmount mount

status:
	@mount | grep " $(MOUNTPOINT) " || echo "$(MOUNTPOINT) is not mounted"
