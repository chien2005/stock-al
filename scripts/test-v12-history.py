"""Offline regression checks for lunch, close labels and incomplete hour buckets."""
import runpy,unittest,pathlib,datetime as dt
prepare=runpy.run_path(str(pathlib.Path(__file__).with_name('v12-prepare.py')))
class SessionBars(unittest.TestCase):
    def test_full_hours_do_not_cross_break_or_auction(self):
        day=int(dt.datetime(2026,11,27,tzinfo=prepare['VN']).timestamp())
        rows=[[day+60*m,1,2,1,2,4] for m in [*range(540,690),*range(780,870),885]]
        hours=prepare['aggregate'](rows,60)
        self.assertEqual([prepare['minute'](r[0]) for r in hours],[540,600,780])
        self.assertEqual([r[5] for r in hours],[240]*3)
        self.assertEqual(len(prepare['aggregate'](rows,15)),16)
        self.assertEqual(len(prepare['aggregate'](rows[1:],15)),15)
    def test_agreement_checks_matched_volume(self):
        self.assertFalse(prepare['same']([0,1,2,1,2,40],[0,1,2,1,2,41]))
if __name__=='__main__':unittest.main()
