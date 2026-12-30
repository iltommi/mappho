"""Run with: python3 -m unittest discover tools"""
import unittest
from unittest import mock

import pcloud_replace


class FakePcloud:
    """One folder; on_clash is what renaming onto a taken name does."""
    def __init__(self, on_clash='replace', drop=0):
        self.files = {1: 'a.jpg', 2: 'a.jpg.mappho-tmp'}
        self.on_clash, self.drop, self.fewest = on_clash, drop, 2

    def __call__(self, method, p):
        if method == 'renamefile':
            if self.drop:
                self.drop -= 1
                raise OSError('timed out')
            other = next((i for i, n in self.files.items() if n == p['toname'] and i != p['fileid']), None)
            name = p['toname']
            if other and self.on_clash == 'refuse':
                raise RuntimeError('pCloud renamefile error 2004: exists')
            if other and self.on_clash == 'both':
                name = 'a (1).jpg'
            elif other:
                del self.files[other]
            self.files[p['fileid']] = name
            return {'metadata': {'name': name}}
        if method == 'stat':
            return {'metadata': {'name': self.files[p['fileid']], 'parentfolderid': 9}}
        if method == 'listfolder':
            return {'metadata': {'contents': [{'fileid': i, 'name': n} for i, n in self.files.items()]}}
        if method == 'deletefile':
            del self.files[p['fileid']]
            return {}
        raise AssertionError(method)


@mock.patch('time.sleep', lambda s: None)
class MoveIntoPlace(unittest.TestCase):
    def test_replaces_whatever_the_server_does_on_a_clash(self):
        for mode in ('replace', 'both', 'refuse'):
            api = FakePcloud(mode)
            pcloud_replace.move_into_place(api, 2, 9, 'a.jpg')
            self.assertEqual(api.files, {2: 'a.jpg'}, mode)

    def test_retries_a_dropped_connection(self):
        api = FakePcloud(drop=2)
        pcloud_replace.move_into_place(api, 2, 9, 'a.jpg')
        self.assertEqual(api.files, {2: 'a.jpg'})

    def test_failure_leaves_the_original(self):
        api = FakePcloud(drop=99)
        with self.assertRaises(RuntimeError):
            pcloud_replace.move_into_place(api, 2, 9, 'a.jpg')
        self.assertEqual(api.files[1], 'a.jpg')


if __name__ == '__main__':
    unittest.main()
