"""Replacing a file on pCloud without a moment where neither copy is in place.

Shared by the other tools; mirrors moveIntoPlace() in src/pcloud.js.
"""

import time


def move_into_place(api, new_fileid, folderid, name, attempts=3):
    """Moves an uploaded file to `name` in `folderid`, replacing what's there.

    api(method, params) must return pCloud's response, and raise if its
    `result` isn't 0 or there was no answer.

    renamefile replaces an existing file atomically, so nothing is deleted
    beforehand. Only if the server keeps both or refuses because the name is
    taken (2004) is the old file deleted explicitly; by then the new content
    is fully uploaded.
    """
    for attempt in range(1, attempts + 1):
        try:
            meta = api('renamefile', {'fileid': new_fileid, 'tofolderid': folderid, 'toname': name}).get('metadata') or {}
            if meta.get('name', name) == name:
                return
        except Exception as e:
            if 'error 2004' not in str(e):
                # Without an answer the rename may still have gone through.
                try:
                    meta = api('stat', {'fileid': new_fileid})['metadata']
                    if meta['name'] == name and meta['parentfolderid'] == folderid:
                        return
                except Exception:
                    pass
                if attempt == attempts:
                    raise RuntimeError(f'{name}: new version uploaded (fileid {new_fileid}) but not moved into place: {e}') from e
                time.sleep(attempt)
                continue
        if attempt == attempts:
            break
        contents = api('listfolder', {'folderid': folderid})['metadata'].get('contents', [])
        for f in contents:
            if not f.get('isfolder') and f['name'] == name and f['fileid'] != new_fileid:
                api('deletefile', {'fileid': f['fileid']})
    raise RuntimeError(f'could not replace {name}; the new version is fileid {new_fileid}')
